import { WorkerEntrypoint } from 'cloudflare:workers';
import app from './hono/webs';
import { email } from './email/email';
import userService from './service/user-service';
import verifyRecordService from './service/verify-record-service';
import emailService from './service/email-service';
import r2Service from './service/r2-service';
import oauthService from './service/oauth-service';
import analysisService from './service/analysis-service';
import { handleWsUpgrade } from './websocket/connect';
import proxyService from './service/proxy-service';
export { MailHub } from './websocket/hub'; // Durable Object 必须从 Worker 入口导出
// Private read-only integration: the mailbox comes from runtime settings, never from the caller.
const inboxScope = " FROM email e JOIN account a ON a.account_id=e.account_id AND a.user_id=e.user_id WHERE lower(a.email)=? AND lower(e.to_email)=? AND a.is_del=0 AND e.is_del=0 AND e.type=0 AND e.status=0";
const inboxFields = "SELECT e.email_id AS id, e.send_email AS sender, e.subject, e.create_time AS received_at_utc, e.message_id";
function inboxDate(value) {
  if (value == null) return null;
  if (typeof value !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error("Expected a timestamp with timezone and seconds");
  return new Date(value).toISOString().slice(0, 19).replace("T", " ");
}
export class DotInboxReader extends WorkerEntrypoint {
  async listInbox(query = {}) {
    const mailbox = String(this.env.DOT_MAIL_RECIPIENT || "").trim().toLowerCase();
    if (!mailbox) throw new Error("Inbox reader not configured");
    const { subject, sender, after, before, before_id, limit } = query ?? {};
    const filters = [], values = [mailbox, mailbox];
    if (typeof subject === "string" && subject.trim()) {
      filters.push("instr(lower(coalesce(e.subject,'')),lower(?)) > 0");
      values.push(subject.trim().slice(0, 200));
    }
    if (typeof sender === "string" && sender.trim()) {
      filters.push("instr(lower(coalesce(e.send_email,'')),lower(?)) > 0");
      values.push(sender.trim().slice(0, 254));
    }
    const begin = inboxDate(after), end = inboxDate(before);
    if (begin) { filters.push("e.create_time >= ?"); values.push(begin); }
    if (end) { filters.push("e.create_time < ?"); values.push(end); }
    if (begin && end && begin >= end) throw new Error("Invalid time window");
    if (before_id != null) {
      if (!Number.isSafeInteger(before_id) || before_id < 1) throw new Error("Invalid cursor");
      filters.push("e.email_id < ?");
      values.push(before_id);
    }
    const count = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 25) : 10;
    const stmt = inboxFields + inboxScope + filters.map(f => " AND " + f).join("") + " ORDER BY e.email_id DESC LIMIT ?";
    const { results = [] } = await this.env.db.prepare(stmt).bind(...values, count + 1).all();
    return { messages: results.slice(0, count), next_before_id: results.length > count ? results[count - 1].id : null };
  }
  async readInboxMessage(id) {
    const mailbox = String(this.env.DOT_MAIL_RECIPIENT || "").trim().toLowerCase();
    if (!mailbox) throw new Error("Inbox reader not configured");
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid message id");
    return await this.env.db.prepare(inboxFields + ", substr(coalesce(e.text,''),1,16000) AS text, length(coalesce(e.text,''))>16000 AS truncated" + inboxScope + " AND e.email_id=? LIMIT 1").bind(mailbox, mailbox, id).first();
  }
}

export default {
	 async fetch(req, env, ctx) {

		const url = new URL(req.url)

		// WebSocket：浏览器连 /realtime，转到 MailHub Durable Object
		if (env.ws && url.pathname === '/realtime') {
			return handleWsUpgrade(req, env);
		}

		// 邮件图片代理：验证邮件正文包含目标 URL 后，由 Worker 代拉图片。
		if (url.pathname === '/proxy') {
			return proxyService.fetchImage({ env }, url.searchParams);
		}

		if (url.pathname.startsWith('/api/')) {
			url.pathname = url.pathname.replace('/api', '')
			req = new Request(url.toString(), req)
			return app.fetch(req, env, ctx);
		}

		if (url.pathname.startsWith('/oss/')) {
			const key = url.pathname.slice('/oss/'.length);
			const resp = await r2Service.toObjResp({ env }, key);
			return resp || new Response('Not Found', { status: 404 });
		}

		 if (['/static/','/attachments/'].some(p => url.pathname.startsWith(p))) {
			 const resp = await r2Service.toObjResp({ env }, url.pathname.substring(1));
			 return resp || new Response('Not Found', { status: 404 });
		 }

		return env.assets.fetch(req);
	},
	email: email,
	async scheduled(c, env, ctx) {
		if (c.cron === '*/30 * * * *') {
			await analysisService.refreshEchartsCache({ env })
			return;
		}

		await verifyRecordService.clearRecord({ env })
		await userService.resetDaySendCount({ env })
		await emailService.completeReceiveAll({ env })
		await emailService.autoClean({ env })
		await analysisService.refreshEchartsCache({ env })
		await oauthService.clearNoBindOathUser({ env })
	},
};

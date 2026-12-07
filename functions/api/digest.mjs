/**
 * The daily Telegram report: one short message about what went out where, what failed
 * and what is still waiting. Pure text, no I/O — agency.mjs does the loading and sending.
 *
 * drafts: [{ title, status, time, results }] for today, in slot order, where results is
 *         a draft's per-channel results ({ telegram: { ok, note }, 'tiktok-he': { ok, error } }).
 * channelNames: { telegram: 'Telegram', ... } the channels that were switched on.
 * connected:    { tiktok: true, ... } what the pipeline can actually post to.
 */

const short = (text, max) => {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const isPrivate = (r) => /private|only you/i.test(r?.note || '');

export function digestText({ date, drafts = [], channelNames = {}, connected = {}, tiktokDaysLeft = null, telegramByBot = false } = {}) {
    const name = (c) => channelNames[c] || c;
    const ok = {}, failed = {}, priv = {}, problems = [];

    for (const d of drafts) {
        for (const [key, r] of Object.entries(d.results || {})) {
            const c = key.split('-')[0];
            if (!(c in channelNames)) continue;
            if (r?.ok) {
                ok[c] = (ok[c] || 0) + 1;
                if (isPrivate(r)) priv[c] = (priv[c] || 0) + 1;
            } else {
                failed[c] = (failed[c] || 0) + 1;
                if (problems.length < 3) problems.push(`"${short(d.title, 45)}" → ${name(c)}: ${short(r?.error || 'failed', 90)}`);
            }
        }
    }

    const posted = drafts.filter(d => d.status === 'posted').length;
    const waiting = drafts.filter(d => d.status !== 'posted');
    const lines = [`📊 Alidealer — ${date}`];

    if (!drafts.length) lines.push('', 'No deals were planned for today.');
    else if (!posted && !Object.keys(ok).length) lines.push('', `⚠ Nothing went out today (${drafts.length} planned).`);
    else lines.push('', `${posted} of ${drafts.length} deals posted.`);

    const summary = Object.keys(channelNames)
        .filter(c => ok[c] || failed[c] || (connected[c] && drafts.length))
        .map(c => {
            const mark = failed[c] ? (ok[c] ? '⚠' : '❌') : ok[c] ? '✅' : '•';
            const bits = [ok[c] && `${ok[c]}`, priv[c] && `${priv[c]} private`, failed[c] && `${failed[c]} failed`].filter(Boolean);
            return `${mark} ${name(c)}${bits.length ? ` ${bits.join(', ')}` : ' nothing yet'}`;
        });
    if (summary.length) lines.push('', summary.join(' · '));

    for (const p of problems) lines.push('', p);

    if (waiting.length) {
        lines.push('', `Waiting: ${waiting.slice(0, 3).map(d => `"${short(d.title, 30)}" (${d.time || '?'})`).join(', ')}`);
    }

    if (tiktokDaysLeft !== null && tiktokDaysLeft <= 30) {
        const left = tiktokDaysLeft <= 0 ? 'has expired' : `expires in ${tiktokDaysLeft} day${tiktokDaysLeft === 1 ? '' : 's'}`;
        lines.push('', `⚠ TikTok login ${left} — press "Connect TikTok" in the Agency tab.`);
    }
    if (telegramByBot) lines.push('', 'Telegram is posted by the GitHub bot; its runs are not tracked here.');

    return lines.join('\n').slice(0, 3500);
}

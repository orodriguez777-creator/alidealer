// Posts one deal per run. The deals are the ones the agency pipeline scheduled for the
// day: that pipeline is also what posts to TikTok, so Telegram and TikTok carry the same
// items. If the pipeline has nothing due (or the API is too old to answer), the bot falls
// back to a date-seeded shuffle of the catalog, so a broken pipeline never mutes it.
const API = 'https://ghzfcfbdwidurfqkjaateras4m0hnndz.lambda-url.eu-central-1.on.aws/';
const ORIGIN = 'https://alidealer.com';
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = process.env.TELEGRAM_CHAT_ID;
const LANG = process.env.POST_LANG || 'he';
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
if (!TOKEN || !CHAT) throw new Error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID');

const he = LANG === 'he';
const hour = new Date().getUTCHours();
const slotRaw = Number(process.env.SLOT);
const slotInput = process.env.SLOT !== undefined && process.env.SLOT !== '' && Number.isFinite(slotRaw) ? Math.abs(slotRaw) % 3 : null;
const slot = slotInput ?? (hour < 10 ? 0 : hour < 14 ? 1 : 2);

// seeded shuffle: same day -> same order, new day -> new order
function rng(seed) {
    let h = 1779033703 ^ seed.length;
    for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
    return () => {
        h = Math.imul(h ^ (h >>> 16), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909);
        return ((h ^= h >>> 16) >>> 0) / 4294967296;
    };
}
const today = new Date().toISOString().slice(0, 10);
const plainImage = (u) => String(u || '').replace(/_\.(webp|avif)$/i, '').replace(/\.jpg_\d+x\d+[^/]*$/i, '.jpg');
const priceOf = (raw) => {
    const m = String(raw || '').match(/\d+(?:[.,]\d{1,2})?/);
    if (!m) return '';
    const n = m[0].replace(',', '.');
    return /₪|ILS|NIS/i.test(raw) ? `₪${n}` : `$${n}`;
};

const res = await fetch(API, { method: 'POST', body: JSON.stringify({ action: 'list' }) });
const { products } = await res.json();
const pool = (products || []).filter(p => p.image);
if (!pool.length) throw new Error('No products came back from the API');

const rand = rng(today);
const order = [...pool];
for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
const shuffled = () => order[slot % order.length];

// Which deal the pipeline scheduled for this slot (a scheduled run takes the slot closest
// to now, a manual run with SLOT takes that slot). No match → nothing to mirror today.
async function pickFromAgency() {
    let deals;
    try {
        const r = await fetch(API, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'agency-today', chat: CHAT }),
            signal: AbortSignal.timeout(20000),
        });
        const d = await r.json().catch(() => ({}));
        if (!Array.isArray(d.deals)) throw new Error(d.error || `HTTP ${r.status}`);
        // the pipeline posts this very channel itself, so a post here would be the second one
        if (d.telegram) return { product: null, why: 'the pipeline posts this Telegram channel itself (Agency → Telegram)' };
        deals = d.deals;
    } catch (e) {
        console.error(`[agency-today] ${e.message}; posting the catalog pick instead`);
        return { product: shuffled(), why: 'the pipeline list was unavailable' };
    }
    if (!deals.length) return { product: null, why: 'the pipeline scheduled no deal for today' };
    const at = (x) => Date.parse(x.slot);
    const match = slotInput !== null
        ? deals[slotInput]
        : deals.reduce((a, b) => Math.abs(at(b) - Date.now()) < Math.abs(at(a) - Date.now()) ? b : a);
    if (!match || (slotInput === null && Math.abs(at(match) - Date.now()) > 3 * 3600000)) {
        return { product: null, why: 'no pipeline deal is due around now' };
    }
    const product = pool.find(x => x.id === match.productId);
    return product
        ? { product, why: '' }
        : { product: null, why: `the pipeline deal ${match.productId} is no longer in the catalog` };
}

const chosen = await pickFromAgency();
if (!chosen.product) {
    console.log(`Nothing posted: ${chosen.why}.`);
    process.exit(0);
}
const p = chosen.product;

const title = (he && p.titleHe) || p.title;
const price = priceOf(p.price);
const link = `${ORIGIN}/d/${he ? 'he/' : ''}${p.id}?s=tg`;

const T = {
    he: {
        hooks: ['מצאתי לכם משהו שימושי 👇', 'הדיל של הרגע 🔥', 'שווה להציץ ב-👇', 'עוד מציאה נבחרת ✨', 'בחרתי עבורכם 🛍️'],
        price: (x) => `💰 ${x} (המחיר כפי שהיה כשבחרנו, עשוי להשתנות ב-AliExpress)`,
        cta: '👉 לצפייה ב-AliExpress:',
        ai: '🤖 נועה היא דמות AI של Alidealer · קישור שותפים',
    },
    en: {
        hooks: ['Found something useful 👇', 'Deal of the moment 🔥', 'Worth a look 👇', 'Another hand-picked find ✨', 'Picked for you 🛍️'],
        price: (x) => `💰 ${x} (price when we picked it, may change on AliExpress)`,
        cta: '👉 See it on AliExpress:',
        ai: '🤖 Noa is Alidealer’s AI character · affiliate link',
    },
}[he ? 'he' : 'en'];

// optional: one fresh line from Gemini (free key); any failure falls back to templates
async function freshLine() {
    if (!GEMINI_KEY) return '';
    try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text:
`You are Noa, a warm upbeat Israeli woman in her mid-20s presenting a deal. Write ONE short sentence (max 120 characters) in ${he ? 'natural everyday Hebrew, feminine first person' : 'casual English'} about this product: "${title}". Use only what the name says. No price, no links, no claims of owning or using it, no hashtags.` }] }],
                generationConfig: { maxOutputTokens: 120, temperature: 1 } }),
            signal: AbortSignal.timeout(20000),
        });
        const d = await r.json();
        return String(d.candidates?.[0]?.content?.parts?.map(x => x.text || '').join('') || '').trim().split('\n')[0].slice(0, 160);
    } catch (e) { console.error('[gemini]', e.message); return ''; }
}

const hook = T.hooks[Math.floor(rand() * T.hooks.length)];
const extra = await freshLine();
const caption = [`${hook}`, `🔥 ${title}`, extra, price && T.price(price), `${T.cta} ${link}`, T.ai].filter(Boolean).join('\n\n').slice(0, 1000);

const tg = async (method, body) => {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const d = await r.json().catch(() => ({}));
    if (!d.ok) throw new Error(`${method}: ${d.description || r.status}`);
};
try { await tg('sendPhoto', { chat_id: CHAT, photo: plainImage(p.image), caption }); }
catch (e) {
    if (!/photo|image|file|wrong type/i.test(e.message)) throw e;
    await tg('sendMessage', { chat_id: CHAT, text: caption });
}
console.log(`Slot ${slot}: posted "${title}"${chosen.why ? ` (${chosen.why})` : ' (the pipeline pick)'}`);

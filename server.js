const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 5050;

app.use(cors());
app.use(express.json());

const CACHE_DIR = path.join(__dirname, 'cache');
const QUESTIONS_CACHE_DIR = path.join(CACHE_DIR, 'questions');
const INDEX_FILE = path.join(CACHE_DIR, 'index.json');
const ANALYTICS_FILE = path.join(CACHE_DIR, 'analytics.json');

if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(QUESTIONS_CACHE_DIR)) fs.mkdirSync(QUESTIONS_CACHE_DIR, { recursive: true });

// --- Telemetry & Analytics State ---
let analytics = {
    totalPageViews: 0,
    totalQuestionsAnswered: 0,
    totalQuestionsSkipped: 0,
    totalCorrect: 0,
    totalIncorrect: 0,
    subjectBreakdown: { rw: 0, math: 0 },
    uniqueVisitors: {}, // { hash: timestamp }
    dailyStats: {}, // { 'YYYY-MM-DD': { views: 0, answers: 0, corrects: 0, uniques: 0 } }
    recentEvents: [],
    referrers: {}
};

try {
    if (fs.existsSync(ANALYTICS_FILE)) {
        const data = JSON.parse(fs.readFileSync(ANALYTICS_FILE, 'utf8'));
        analytics = { ...analytics, ...data };
    }
} catch (e) {
    console.warn('[Analytics] Starting with fresh analytics data.');
}

function saveAnalytics() {
    try {
        fs.writeFileSync(ANALYTICS_FILE, JSON.stringify(analytics, null, 2));
    } catch (e) {}
}

// Pageview Tracker Middleware
app.use((req, res, next) => {
    if (req.method === 'GET' && (req.path === '/' || req.path.startsWith('/sat') || req.path.startsWith('/openboard') || req.path === '/index.html')) {
        const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
        const ua = req.headers['user-agent'] || '';
        const ref = req.headers['referer'] || 'Direct';
        const hash = crypto.createHash('sha256').update(`${ip}-${ua}`).digest('hex').slice(0, 16);
        const today = new Date().toISOString().slice(0, 10);

        analytics.totalPageViews++;
        analytics.uniqueVisitors[hash] = Date.now();

        if (!analytics.dailyStats[today]) {
            analytics.dailyStats[today] = { views: 0, answers: 0, corrects: 0, uniques: 0 };
        }
        analytics.dailyStats[today].views++;

        let refDomain = 'Direct';
        try {
            if (ref && ref !== 'Direct') {
                refDomain = new URL(ref).hostname || ref;
            }
        } catch (e) {}
        analytics.referrers[refDomain] = (analytics.referrers[refDomain] || 0) + 1;

        saveAnalytics();
    }
    next();
});
const staticOpts = { index: false, redirect: false };
app.use(express.static(path.join(__dirname, 'public'), staticOpts));
app.use('/sat', express.static(path.join(__dirname, 'public'), staticOpts));
app.use('/openboard/sat', express.static(path.join(__dirname, 'public'), staticOpts));
app.use('/openboard', express.static(path.join(__dirname, 'public'), staticOpts));

const LOOKUP_URL = 'https://qbank-api.collegeboard.org/msreportingquestionbank-prod/questionbank/lookup';
const GET_QUESTIONS_URL = 'https://qbank-api.collegeboard.org/msreportingquestionbank-prod/questionbank/digital/get-questions';
const GET_QUESTION_URL = 'https://qbank-api.collegeboard.org/msreportingquestionbank-prod/questionbank/digital/get-question';

let questionIndex = [];
let liveItemIds = new Set();
let domainInfo = {
    rw: [],
    math: []
};

function fixRelativeUrls(html) {
    if (!html || typeof html !== 'string') return html;
    return html
        .replace(/src=["'](\/[^"']+)["']/gi, 'src="https://satsuitequestionbank.collegeboard.org$1"')
        .replace(/<span[^>]*class=["'][^"']*sr-only[^"']*["'][^>]*>\s*blank\s*<\/span>/gi, '')
        .replace(/\bblank\s*(<span[^>]*>)?______/gi, '$1______')
        .replace(/______\s*(<\/span>)?\s*\bblank\b/gi, '______$1');
}

async function loadIndex() {
    try {
        if (fs.existsSync(INDEX_FILE)) {
            const cached = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
            if (cached.questions && cached.questions.length > 0) {
                console.log(`[Index] Loaded ${cached.questions.length} questions from local cache.`);
                questionIndex = cached.questions.filter(q => q && q.external_id);
                liveItemIds = new Set(cached.liveItemIds || []);
                domainInfo = cached.domainInfo || domainInfo;
                return;
            }
        }
    } catch (e) {
        console.warn('[Index] Cache read error, refreshing from upstream...', e.message);
    }

    console.log('[Index] Fetching fresh question catalog from College Board...');
    try {
        const lookupRes = await fetch(LOOKUP_URL, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        const lookup = await lookupRes.json();

        const readingLive = lookup.readingLiveItems || [];
        const mathLive = lookup.mathLiveItems || [];
        liveItemIds = new Set([...readingLive, ...mathLive]);

        const rawDomains = lookup.lookupData?.domain || {};
        domainInfo.rw = (rawDomains['R&W'] || []).map(d => ({
            code: d.primaryClassCd,
            name: d.text,
            skills: (d.skill || []).map(s => s.text)
        }));
        domainInfo.math = (rawDomains['Math'] || []).map(d => ({
            code: d.primaryClassCd,
            name: d.text,
            skills: (d.skill || []).map(s => s.text)
        }));

        // Fetch RW questions
        const rwRes = await fetch(GET_QUESTIONS_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
            body: JSON.stringify({ asmtEventId: 99, test: 1, domain: 'INI,CAS,EOI,SEC' })
        });
        const rwList = await rwRes.json();

        // Fetch Math questions
        const mathRes = await fetch(GET_QUESTIONS_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
            body: JSON.stringify({ asmtEventId: 99, test: 2, domain: 'H,P,Q,S' })
        });
        const mathList = await mathRes.json();

        const processed = [];
        for (const q of rwList) {
            processed.push({
                external_id: q.external_id,
                questionId: q.questionId,
                subject: 'rw',
                domainCode: q.primary_class_cd,
                domainDesc: q.primary_class_cd_desc,
                skillCode: q.skill_cd,
                skillDesc: q.skill_desc,
                difficulty: q.difficulty,
                isLiveItem: liveItemIds.has(q.external_id)
            });
        }
        for (const q of mathList) {
            processed.push({
                external_id: q.external_id,
                questionId: q.questionId,
                subject: 'math',
                domainCode: q.primary_class_cd,
                domainDesc: q.primary_class_cd_desc,
                skillCode: q.skill_cd,
                skillDesc: q.skill_desc,
                difficulty: q.difficulty,
                isLiveItem: liveItemIds.has(q.external_id)
            });
        }

        questionIndex = processed;
        fs.writeFileSync(INDEX_FILE, JSON.stringify({
            updatedAt: Date.now(),
            liveItemIds: Array.from(liveItemIds),
            domainInfo,
            questions: questionIndex
        }, null, 2));

        console.log(`[Index] Successfully indexed ${questionIndex.length} questions (${rwList.length} R&W, ${mathList.length} Math).`);
    } catch (err) {
        console.error('[Index] Failed to initialize catalog:', err);
    }
}

async function getQuestionDetail(externalId) {
    const cachedPath = path.join(QUESTIONS_CACHE_DIR, `${externalId}.json`);
    if (fs.existsSync(cachedPath)) {
        try {
            const data = JSON.parse(fs.readFileSync(cachedPath, 'utf8'));
            if (data && (data.stem || data.stimulus)) {
                return data;
            }
        } catch (e) {}
    }

    const res = await fetch(GET_QUESTION_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({ external_id: externalId })
    });
    if (!res.ok) {
        throw new Error(`Upstream error ${res.status}`);
    }
    const data = await res.json();
    if (data && (data.stem || data.stimulus)) {
        fs.writeFileSync(cachedPath, JSON.stringify(data));
    }
    return data;
}

// --- APIs ---

// 1. Filter counts
app.get(['/api/filters', '/openboard/sat/api/filters', '/openboard/api/filters', '/sat/api/filters'], (req, res) => {
    const diffCounts = { E: 0, M: 0, H: 0 };
    const subjectCounts = { rw: 0, math: 0 };
    const formatCounts = { all: questionIndex.length, spr: 0, mcq: 0 };
    for (const q of questionIndex) {
        if (diffCounts[q.difficulty] !== undefined) diffCounts[q.difficulty]++;
        if (subjectCounts[q.subject] !== undefined) subjectCounts[q.subject]++;
        if (q.type === 'spr') formatCounts.spr++;
        else if (q.type === 'mcq') formatCounts.mcq++;
    }

    res.json({
        total: questionIndex.length,
        subjectCounts,
        diffCounts,
        formatCounts,
        domainInfo,
        activePracticeItemsCount: liveItemIds.size
    });
});

const USER_HISTORY_FILE = path.join(CACHE_DIR, 'user_history.json');

// 1.5 Sync Client Practice History
app.post(['/api/history/sync', '/openboard/sat/api/history/sync', '/openboard/api/history/sync', '/sat/api/history/sync'], (req, res) => {
    try {
        const newItems = Array.isArray(req.body) ? req.body : (req.body?.history || []);
        if (!Array.isArray(newItems) || newItems.length === 0) {
            return res.json({ ok: true, count: 0 });
        }

        let existing = [];
        if (fs.existsSync(USER_HISTORY_FILE)) {
            try { existing = JSON.parse(fs.readFileSync(USER_HISTORY_FILE, 'utf8')); } catch(e) {}
        }

        const seen = new Set(existing.map(item => `${item.external_id}_${item.timestamp}`));
        let added = 0;
        for (const item of newItems) {
            const key = `${item.external_id}_${item.timestamp}`;
            if (!seen.has(key)) {
                seen.add(key);
                existing.push(item);
                added++;
            }
        }

        existing.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        fs.writeFileSync(USER_HISTORY_FILE, JSON.stringify(existing, null, 2));
        console.log(`[History Sync] Received ${newItems.length} items, added ${added} new. Total stored: ${existing.length}`);
        return res.json({ ok: true, added, total: existing.length });
    } catch (err) {
        console.error('[History Sync Error]', err);
        return res.status(500).json({ error: 'Failed to sync history' });
    }
});

// 1.6 Drill Telemetry & Progress Sync
const DRILL_PROGRESS_FILE = path.join(CACHE_DIR, 'curated_drill_progress.json');

app.post(['/api/test/drill_sync', '/openboard/sat/api/test/drill_sync', '/openboard/api/test/drill_sync', '/sat/api/test/drill_sync'], (req, res) => {
    try {
        const payload = req.body || {};
        payload.lastUpdated = new Date().toISOString();
        fs.writeFileSync(DRILL_PROGRESS_FILE, JSON.stringify(payload, null, 2));
        return res.json({ ok: true, timestamp: payload.lastUpdated });
    } catch (err) {
        console.error('[Drill Sync Error]', err);
        return res.status(500).json({ error: 'Failed to sync drill progress' });
    }
});

app.get(['/api/test/drill_progress', '/openboard/sat/api/test/drill_progress', '/openboard/api/test/drill_progress', '/sat/api/test/drill_progress'], (req, res) => {
    try {
        if (fs.existsSync(DRILL_PROGRESS_FILE)) {
            const data = JSON.parse(fs.readFileSync(DRILL_PROGRESS_FILE, 'utf8'));
            return res.json(data);
        }
        return res.json({ active: false });
    } catch (err) {
        return res.status(500).json({ error: 'Failed to read drill progress' });
    }
});

// 2. Client Telemetry
app.post(['/api/telemetry', '/openboard/sat/api/telemetry', '/openboard/api/telemetry', '/sat/api/telemetry'], (req, res) => {
    const { type, subject, correct, difficulty } = req.body || {};
    const today = new Date().toISOString().slice(0, 10);
    if (!analytics.dailyStats[today]) {
        analytics.dailyStats[today] = { views: 0, answers: 0, corrects: 0, uniques: 0 };
    }

    if (type === 'answer') {
        analytics.totalQuestionsAnswered++;
        analytics.dailyStats[today].answers = (analytics.dailyStats[today].answers || 0) + 1;
        if (correct) {
            analytics.totalCorrect++;
            analytics.dailyStats[today].corrects = (analytics.dailyStats[today].corrects || 0) + 1;
        } else {
            analytics.totalIncorrect++;
        }
        if (subject && analytics.subjectBreakdown[subject] !== undefined) {
            analytics.subjectBreakdown[subject]++;
        }
        analytics.recentEvents.unshift({
            type: 'answer',
            subject: subject || 'mixed',
            correct: !!correct,
            difficulty: difficulty || 'M',
            time: Date.now()
        });
        if (analytics.recentEvents.length > 40) analytics.recentEvents.pop();
    } else if (type === 'skip') {
        analytics.totalQuestionsSkipped++;
        analytics.recentEvents.unshift({
            type: 'skip',
            subject: subject || 'mixed',
            time: Date.now()
        });
        if (analytics.recentEvents.length > 40) analytics.recentEvents.pop();
    }

    saveAnalytics();
    res.json({ ok: true });
});

// 3. Analytics stats API
app.get(['/api/analytics', '/openboard/sat/api/analytics', '/openboard/api/analytics', '/sat/api/analytics'], (req, res) => {
    const totalUniques = Object.keys(analytics.uniqueVisitors).length;
    const today = new Date().toISOString().slice(0, 10);
    const todayStats = analytics.dailyStats[today] || { views: 0, answers: 0, corrects: 0 };
    const accuracy = analytics.totalQuestionsAnswered > 0
        ? Math.round((analytics.totalCorrect / analytics.totalQuestionsAnswered) * 100)
        : 0;

    res.json({
        totalPageViews: analytics.totalPageViews,
        totalUniqueVisitors: totalUniques,
        totalQuestionsAnswered: analytics.totalQuestionsAnswered,
        totalQuestionsSkipped: analytics.totalQuestionsSkipped,
        accuracy: `${accuracy}%`,
        subjectBreakdown: analytics.subjectBreakdown,
        today: {
            date: today,
            views: todayStats.views || 0,
            answers: todayStats.answers || 0,
            corrects: todayStats.corrects || 0
        },
        referrers: analytics.referrers,
        recentEvents: analytics.recentEvents.slice(0, 20)
    });
});

// 4. Random Question
app.get(['/api/question/random', '/openboard/sat/api/question/random', '/openboard/api/question/random', '/sat/api/question/random'], async (req, res) => {
    try {
        const { subject, domain, difficulty, format, excludeActive, excludeIds } = req.query;

        const excludeSet = new Set((excludeIds || '').split(',').map(s => s.trim()).filter(Boolean));

        const matchCandidate = (q, ignoreExclude = false) => {
            if (!q || !q.external_id) return false;
            if (!ignoreExclude && excludeSet.has(q.external_id)) return false;
            if (excludeActive === 'true' && q.isLiveItem) return false;
            if (subject && subject !== 'all' && q.subject !== subject) return false;
            if (difficulty && difficulty !== 'all') {
                const diffList = difficulty.split(',').map(s => s.trim()).filter(Boolean);
                if (diffList.length > 0 && !diffList.includes(q.difficulty)) return false;
            }
            // Format filtering: SPR (Free Response) is Math only
            if (format === 'spr') {
                if (q.subject === 'rw') return false;
                if (q.type && q.type !== 'spr') return false;
            } else if (format === 'mcq') {
                if (q.type && q.type !== 'mcq') return false;
            }
            if (domain && domain !== 'all') {
                const domList = domain.split(',').map(s => s.trim()).filter(Boolean);
                if (domList.length > 0 && !domList.includes(q.domainCode)) return false;
            }
            return true;
        };

        let candidates = questionIndex.filter(q => matchCandidate(q, false));

        // If candidates exhausted due to excludeIds, reset exclude set
        if (candidates.length === 0) {
            candidates = questionIndex.filter(q => matchCandidate(q, true));
        }

        if (candidates.length === 0) {
            return res.status(404).json({ error: 'No questions match the selected criteria.' });
        }

        // Balance Math and Reading & Writing 50/50 when "All SAT" is selected
        if ((!subject || subject === 'all') && (!domain || domain === 'all') && format !== 'spr') {
            const mathPool = candidates.filter(q => q.subject === 'math');
            const rwPool = candidates.filter(q => q.subject === 'rw');
            if (mathPool.length > 0 && rwPool.length > 0) {
                candidates = Math.random() < 0.5 ? mathPool : rwPool;
            }
        }

        let detail = null;
        let meta = null;
        for (let attempt = 0; attempt < 10 && candidates.length > 0; attempt++) {
            const randomIndex = Math.floor(Math.random() * candidates.length);
            meta = candidates[randomIndex];
            try {
                detail = await getQuestionDetail(meta.external_id);
                if (detail && (detail.stem || detail.stimulus)) {
                    if (format && format !== 'all' && detail.type && detail.type !== format) {
                        candidates.splice(randomIndex, 1);
                        continue;
                    }
                    break;
                }
            } catch (err) {
                console.warn(`[getQuestionDetail] Failed for ${meta.external_id}: ${err.message}. Retrying candidate...`);
                candidates.splice(randomIndex, 1);
            }
        }

        if (!detail) {
            return res.status(500).json({ error: 'Failed to retrieve question details from upstream.' });
        }

        const letters = ['A', 'B', 'C', 'D'];
        const options = (detail.answerOptions || []).map((opt, i) => ({
            id: opt.id,
            letter: letters[i] || String(i + 1),
            content: fixRelativeUrls(opt.content)
        }));

        res.json({
            meta: {
                ...meta,
                difficultyLabel: meta.difficulty === 'E' ? 'Easy' : meta.difficulty === 'M' ? 'Medium' : 'Hard',
                subjectLabel: meta.subject === 'rw' ? 'Reading & Writing' : 'Math',
                matchingCount: candidates.length,
                format: detail.type || meta.type || 'mcq'
            },
            type: detail.type || 'mcq',
            stimulus: fixRelativeUrls(detail.stimulus),
            stem: fixRelativeUrls(detail.stem),
            options,
            correctAnswer: detail.correct_answer || [],
            rationale: fixRelativeUrls(detail.rationale)
        });
    } catch (err) {
        console.error('Error fetching random question:', err);
        res.status(500).json({ error: 'Failed to retrieve question.' });
    }
});

// 5. Specific Question by external_id
app.get(['/api/question/:externalId', '/openboard/sat/api/question/:externalId', '/openboard/api/question/:externalId', '/sat/api/question/:externalId'], async (req, res) => {
    try {
        const { externalId } = req.params;
        const meta = questionIndex.find(q => q.external_id === externalId) || {};
        const detail = await getQuestionDetail(externalId);

        const letters = ['A', 'B', 'C', 'D'];
        const options = (detail.answerOptions || []).map((opt, i) => ({
            id: opt.id,
            letter: letters[i] || String(i + 1),
            content: fixRelativeUrls(opt.content)
        }));

        res.json({
            meta: {
                ...meta,
                difficultyLabel: meta.difficulty === 'E' ? 'Easy' : meta.difficulty === 'M' ? 'Medium' : 'Hard',
                subjectLabel: meta.subject === 'rw' ? 'Reading & Writing' : 'Math'
            },
            type: detail.type,
            stimulus: fixRelativeUrls(detail.stimulus),
            stem: fixRelativeUrls(detail.stem),
            options,
            correctAnswer: detail.correct_answer || [],
            rationale: fixRelativeUrls(detail.rationale)
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to retrieve question details.' });
    }
});

// 6. Practice Test Generator
function shuffleArray(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function sampleBalancedList(pool, count) {
    if (!pool || pool.length === 0) return [];
    if (pool.length <= count) return shuffleArray(pool);
    const targetE = Math.max(1, Math.round(count * 0.25));
    const targetH = Math.max(1, Math.round(count * 0.25));
    const targetM = Math.max(1, count - targetE - targetH);

    const easy = shuffleArray(pool.filter(q => q.difficulty === 'E'));
    const med = shuffleArray(pool.filter(q => q.difficulty === 'M'));
    const hard = shuffleArray(pool.filter(q => q.difficulty === 'H'));

    const picked = [
        ...easy.slice(0, targetE),
        ...med.slice(0, targetM),
        ...hard.slice(0, targetH)
    ];

    if (picked.length < count) {
        const pickedIds = new Set(picked.map(p => p.external_id));
        const rem = shuffleArray(pool.filter(q => !pickedIds.has(q.external_id)));
        picked.push(...rem.slice(0, count - picked.length));
    }
    return shuffleArray(picked.slice(0, count));
}

// Canonical Digital SAT Ordering Specifications (College Board Assessment Framework)
const RW_DOMAIN_ORDER = {
    'CAS': 1, // Craft and Structure
    'INI': 2, // Information and Ideas
    'SEC': 3, // Standard English Conventions
    'EOI': 4  // Expression of Ideas
};

const RW_SKILL_ORDER = {
    'WIC': 1, // Words in Context
    'TSP': 2, // Text Structure and Purpose
    'CTC': 3, // Cross-Text Connections
    'CID': 4, // Central Ideas and Details
    'COE': 5, // Command of Evidence
    'INF': 6, // Inferences
    'BOU': 7, // Boundaries
    'FSS': 8, // Form, Structure, and Sense
    'TRA': 9, // Transitions
    'SYN': 10 // Rhetorical Synthesis (Student notes)
};

const DIFF_WEIGHT = {
    'E': 1,
    'M': 2,
    'H': 3
};

function getRwSkillRank(skillCode) {
    if (!skillCode) return 99;
    const s = String(skillCode).toUpperCase();
    for (const [code, rank] of Object.entries(RW_SKILL_ORDER)) {
        if (s.startsWith(code)) return rank;
    }
    return 99;
}

function sortOfficialSatList(list) {
    return [...list].sort((a, b) => {
        // 1. Section order: R&W (1) -> Math (2)
        const secA = (a.section || a.subject) === 'rw' ? 1 : 2;
        const secB = (b.section || b.subject) === 'rw' ? 1 : 2;
        if (secA !== secB) return secA - secB;

        // 2. Module order (e.g. Module 1 -> Module 2)
        const modA = a.module || 1;
        const modB = b.module || 1;
        if (modA !== modB) return modA - modB;

        // 3. Section-specific authentic Digital SAT ordering
        if (secA === 1) {
            // Reading & Writing: Domain -> Skill -> Difficulty (Ascending E -> M -> H)
            const domA = RW_DOMAIN_ORDER[a.domainCode] || 99;
            const domB = RW_DOMAIN_ORDER[b.domainCode] || 99;
            if (domA !== domB) return domA - domB;

            const skillA = getRwSkillRank(a.skillCode);
            const skillB = getRwSkillRank(b.skillCode);
            if (skillA !== skillB) return skillA - skillB;

            const diffA = DIFF_WEIGHT[a.difficulty] || 2;
            const diffB = DIFF_WEIGHT[b.difficulty] || 2;
            return diffA - diffB;
        } else {
            // Math: MCQ first (Q1-17), then SPR (Q18-22).
            // Within each format, progress Difficulty ascending (E -> M -> H) with domains interleaved
            const typeA = String(a.type || 'mcq').toLowerCase() === 'spr' ? 2 : 1;
            const typeB = String(b.type || 'mcq').toLowerCase() === 'spr' ? 2 : 1;
            if (typeA !== typeB) return typeA - typeB;

            const diffA = DIFF_WEIGHT[a.difficulty] || 2;
            const diffB = DIFF_WEIGHT[b.difficulty] || 2;
            return diffA - diffB;
        }
    });
}

function pickSkillBalanced(pool, domain, skillPrefix, targetCount) {
    const matching = pool.filter(q => q.domainCode === domain && q.skillCode && q.skillCode.toUpperCase().startsWith(skillPrefix));
    let picked = sampleBalancedList(matching, targetCount);
    if (picked.length < targetCount) {
        const remaining = pool.filter(q => q.domainCode === domain && !picked.some(p => p.external_id === q.external_id));
        picked.push(...sampleBalancedList(remaining, targetCount - picked.length));
    }
    return picked;
}

async function hydrateQuestionMeta(meta) {
    if (!meta || !meta.external_id) return null;
    try {
        const detail = await getQuestionDetail(meta.external_id);
        if (!detail || (!detail.stem && !detail.stimulus)) return null;

        const letters = ['A', 'B', 'C', 'D'];
        const options = (detail.answerOptions || []).map((opt, i) => ({
            id: opt.id,
            letter: letters[i] || String(i + 1),
            content: fixRelativeUrls(opt.content)
        }));

        return {
            external_id: meta.external_id,
            questionId: meta.questionId,
            module: meta.module || 1,
            moduleLabel: meta.moduleLabel || '',
            section: meta.section || meta.subject,
            type: detail.type || meta.type || 'mcq',
            subject: meta.subject,
            subjectLabel: meta.subject === 'rw' ? 'Reading & Writing' : 'Math',
            domainCode: meta.domainCode,
            domainDesc: meta.domainDesc,
            skillCode: meta.skillCode,
            skillDesc: meta.skillDesc,
            difficulty: meta.difficulty,
            difficultyLabel: meta.difficulty === 'E' ? 'Easy' : meta.difficulty === 'M' ? 'Medium' : 'Hard',
            stimulus: fixRelativeUrls(detail.stimulus),
            stem: fixRelativeUrls(detail.stem),
            options,
            correctAnswer: detail.correct_answer || [],
            rationale: fixRelativeUrls(detail.rationale)
        };
    } catch (e) {
        console.warn(`[hydrateQuestionMeta] Failed for ${meta.external_id}: ${e.message}`);
        return null;
    }
}

app.get(['/api/test/generate', '/openboard/sat/api/test/generate', '/openboard/api/test/generate', '/sat/api/test/generate'], async (req, res) => {
    try {
        const { preset = 'rw_section', subject, count, timeMinutes, difficulty, domain, excludeActive = 'true' } = req.query;
        const doExcludeActive = excludeActive === 'true';

        let pool = questionIndex.filter(q => q && q.external_id);
        if (doExcludeActive) {
            pool = pool.filter(q => !q.isLiveItem);
        }

        let selectedMetas = [];
        let title = '';
        let testSubject = 'rw';
        let allottedMinutes = 64;

        // Helper to sample authentic 22-question Math module: 17 MCQ + 5 SPR sorted Easy -> Medium -> Hard
        function sampleMathModule(sourcePool, modNum = 1, secPrefix = '') {
            const h_mcq = sampleBalancedList(sourcePool.filter(q => q.domainCode === 'H' && q.type === 'mcq'), 5);
            const h_spr = sampleBalancedList(sourcePool.filter(q => q.domainCode === 'H' && q.type === 'spr'), 2);
            const p_mcq = sampleBalancedList(sourcePool.filter(q => q.domainCode === 'P' && q.type === 'mcq'), 5);
            const p_spr = sampleBalancedList(sourcePool.filter(q => q.domainCode === 'P' && q.type === 'spr'), 2);
            const q_mcq = sampleBalancedList(sourcePool.filter(q => q.domainCode === 'Q' && q.type === 'mcq'), 3);
            const q_spr = sampleBalancedList(sourcePool.filter(q => q.domainCode === 'Q' && q.type === 'spr'), 1);
            const s_mcq = sampleBalancedList(sourcePool.filter(q => q.domainCode === 'S' && q.type === 'mcq'), 4);

            // Shuffle each list so topics are interleaved within difficulty tiers
            const mcqs = shuffleArray([...h_mcq, ...p_mcq, ...q_mcq, ...s_mcq]);
            const sprs = shuffleArray([...h_spr, ...p_spr, ...q_spr]);

            const label = secPrefix ? `${secPrefix} — Module ${modNum}` : `Module ${modNum}`;
            const tagged = [...mcqs, ...sprs].map(q => ({
                ...q,
                module: modNum,
                moduleLabel: label,
                section: 'math'
            }));

            return sortOfficialSatList(tagged);
        }

        // Helper to sample authentic 27-question R&W module matching College Board domain & skill distribution
        // Craft & Structure (7): 4 WIC, 2 TSP, 1 CTC
        // Information & Ideas (7): 2 CID, 3 COE, 2 INF
        // Standard English Conventions (7): 4 BOU, 3 FSS
        // Expression of Ideas (6): 3 TRA, 3 SYN
        function sampleRwModule(sourcePool, modNum = 1, secPrefix = '') {
            const used = new Set();
            function pick(domain, skillPrefix, cnt) {
                const rem = sourcePool.filter(q => !used.has(q.external_id));
                const res = pickSkillBalanced(rem, domain, skillPrefix, cnt);
                res.forEach(q => used.add(q.external_id));
                return res;
            }

            const items = [
                ...pick('CAS', 'WIC', 4),
                ...pick('CAS', 'TSP', 2),
                ...pick('CAS', 'CTC', 1),
                ...pick('INI', 'CID', 2),
                ...pick('INI', 'COE', 3),
                ...pick('INI', 'INF', 2),
                ...pick('SEC', 'BOU', 4),
                ...pick('SEC', 'FSS', 3),
                ...pick('EOI', 'TRA', 3),
                ...pick('EOI', 'SYN', 3)
            ];

            const label = secPrefix ? `${secPrefix} — Module ${modNum}` : `Module ${modNum}`;
            const tagged = items.map(q => ({
                ...q,
                module: modNum,
                moduleLabel: label,
                section: 'rw'
            }));

            return sortOfficialSatList(tagged);
        }

        if (preset === 'curated_drill' || preset === 'drill_91') {
            testSubject = 'all';
            allottedMinutes = 0; // Untimed / self-paced drill by default
            const parsedMinutes = parseInt(timeMinutes);
            if (!isNaN(parsedMinutes) && parsedMinutes > 0) {
                allottedMinutes = parsedMinutes;
            }
            title = 'SAT Practice Drill (91 Questions)';
            const metaFile = path.join(CACHE_DIR, 'drill_91_meta.json');
            if (fs.existsSync(metaFile)) {
                selectedMetas = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
                // Fisher-Yates shuffle to randomize drill question order
                for (let i = selectedMetas.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    const temp = selectedMetas[i];
                    selectedMetas[i] = selectedMetas[j];
                    selectedMetas[j] = temp;
                }
            }
        } else if (preset === 'rw_section') {
            testSubject = 'rw';
            allottedMinutes = 64; // 2 x 32 min
            title = 'Digital SAT Reading & Writing Section (Full 54 Questions)';
            const rwPool = pool.filter(q => q.subject === 'rw');

            const mod1 = sampleRwModule(rwPool, 1);
            const pickedIds = new Set(mod1.map(q => q.external_id));
            const rwPoolRem = rwPool.filter(q => !pickedIds.has(q.external_id));
            const mod2 = sampleRwModule(rwPoolRem, 2);

            selectedMetas = [...mod1, ...mod2];
        } else if (preset === 'math_section') {
            testSubject = 'math';
            allottedMinutes = 70; // 2 x 35 min
            title = 'Digital SAT Math Section (Full 44 Questions)';
            const mathPool = pool.filter(q => q.subject === 'math');

            const mod1 = sampleMathModule(mathPool, 1);
            const pickedIds = new Set(mod1.map(q => q.external_id));
            const mathPoolRem = mathPool.filter(q => !pickedIds.has(q.external_id));
            const mod2 = sampleMathModule(mathPoolRem, 2);

            selectedMetas = [...mod1, ...mod2];
        } else if (preset === 'full_exam') {
            testSubject = 'all';
            allottedMinutes = 134; // 64m RW + 70m Math
            title = 'Digital SAT Full-Length Exam Simulation (98 Questions)';
            const rwPool = pool.filter(q => q.subject === 'rw');
            const mathPool = pool.filter(q => q.subject === 'math');

            // RW Module 1 & 2
            const rwMod1 = sampleRwModule(rwPool, 1, 'Section 1: R&W');
            const rwPicked = new Set(rwMod1.map(q => q.external_id));
            const rwPoolRem = rwPool.filter(q => !rwPicked.has(q.external_id));
            const rwMod2 = sampleRwModule(rwPoolRem, 2, 'Section 1: R&W');

            // Math Module 1 & 2
            const mathMod1 = sampleMathModule(mathPool, 1, 'Section 2: Math');
            const mathPicked = new Set(mathMod1.map(q => q.external_id));
            const mathPoolRem = mathPool.filter(q => !mathPicked.has(q.external_id));
            const mathMod2 = sampleMathModule(mathPoolRem, 2, 'Section 2: Math');

            selectedMetas = [...rwMod1, ...rwMod2, ...mathMod1, ...mathMod2];
        } else if (preset === 'rw_module') {
            testSubject = 'rw';
            allottedMinutes = 32;
            title = 'Digital SAT Reading & Writing Practice Module (27 Questions)';
            const rwPool = pool.filter(q => q.subject === 'rw');
            selectedMetas = sampleRwModule(rwPool, 1);
        } else if (preset === 'math_module') {
            testSubject = 'math';
            allottedMinutes = 35;
            title = 'Digital SAT Math Practice Module (22 Questions)';
            const mathPool = pool.filter(q => q.subject === 'math');
            selectedMetas = sampleMathModule(mathPool, 1);
        } else if (preset === 'mini') {
            const requestedSubj = subject === 'math' ? 'math' : (subject === 'rw' ? 'rw' : 'all');
            testSubject = requestedSubj;
            allottedMinutes = 15;
            title = `Digital SAT Mini Diagnostic (${requestedSubj === 'rw' ? 'R&W' : requestedSubj === 'math' ? 'Math' : 'Mixed'})`;

            if (requestedSubj === 'rw') {
                const rwPool = pool.filter(q => q.subject === 'rw');
                const cas = sampleBalancedList(rwPool.filter(q => q.domainCode === 'CAS'), 3);
                const ini = sampleBalancedList(rwPool.filter(q => q.domainCode === 'INI'), 3);
                const sec = sampleBalancedList(rwPool.filter(q => q.domainCode === 'SEC'), 2);
                const eoi = sampleBalancedList(rwPool.filter(q => q.domainCode === 'EOI'), 2);
                selectedMetas = sortOfficialSatList([...cas, ...ini, ...sec, ...eoi].map(q => ({
                    ...q,
                    module: 1,
                    moduleLabel: 'Mini Diagnostic',
                    section: 'rw'
                })));
            } else if (requestedSubj === 'math') {
                const mathPool = pool.filter(q => q.subject === 'math');
                const mcqs = sampleBalancedList(mathPool.filter(q => q.type === 'mcq'), 8);
                const sprs = sampleBalancedList(mathPool.filter(q => q.type === 'spr'), 2);
                selectedMetas = sortOfficialSatList([...mcqs, ...sprs].map(q => ({
                    ...q,
                    module: 1,
                    moduleLabel: 'Mini Diagnostic',
                    section: 'math'
                })));
            } else {
                const rwPool = pool.filter(q => q.subject === 'rw');
                const mathPool = pool.filter(q => q.subject === 'math');
                const rwItems = sampleBalancedList(rwPool, 5).map(q => ({
                    ...q,
                    module: 1,
                    moduleLabel: 'Mini Diagnostic (R&W)',
                    section: 'rw'
                }));
                const mathMcqs = sampleBalancedList(mathPool.filter(q => q.type === 'mcq'), 4);
                const mathSpr = sampleBalancedList(mathPool.filter(q => q.type === 'spr'), 1);
                const mathItems = [...mathMcqs, ...mathSpr].map(q => ({
                    ...q,
                    module: 2,
                    moduleLabel: 'Mini Diagnostic (Math)',
                    section: 'math'
                }));
                selectedMetas = sortOfficialSatList([...rwItems, ...mathItems]);
            }
        } else {
            // Custom test
            testSubject = subject || 'all';
            let customPool = pool;
            if (testSubject !== 'all') {
                customPool = customPool.filter(q => q.subject === testSubject);
            }
            if (difficulty && difficulty !== 'all') {
                const diffList = difficulty.split(',').map(d => d.trim()).filter(Boolean);
                if (diffList.length > 0) {
                    customPool = customPool.filter(q => diffList.includes(q.difficulty));
                }
            }
            if (domain && domain !== 'all') {
                const domList = domain.split(',').map(d => d.trim()).filter(Boolean);
                if (domList.length > 0) {
                    customPool = customPool.filter(q => domList.includes(q.domainCode));
                }
            }
            const targetCount = Math.max(1, Math.min(200, parseInt(count) || 20));
            const parsedMinutes = parseInt(timeMinutes);
            allottedMinutes = (!isNaN(parsedMinutes) && parsedMinutes >= 0)
                ? parsedMinutes
                : Math.round(targetCount * 1.5);
            const durationLabel = allottedMinutes > 0 ? `${allottedMinutes} min` : 'Untimed';
            title = `Custom SAT Practice Test (${targetCount} Questions • ${durationLabel})`;

            if (testSubject === 'rw') {
                const picked = sampleBalancedList(customPool, targetCount);
                selectedMetas = sortOfficialSatList(picked.map(q => ({
                    ...q,
                    module: 1,
                    moduleLabel: 'Custom Set',
                    section: 'rw'
                })));
            } else if (testSubject === 'math') {
                const mcqPool = customPool.filter(q => q.type === 'mcq');
                const sprPool = customPool.filter(q => q.type === 'spr');
                let picked = [];
                if (mcqPool.length > 0 && sprPool.length > 0) {
                    const sprCount = Math.max(0, Math.round(targetCount * 0.22));
                    const mcqCount = targetCount - sprCount;
                    const pickedMcqs = sampleBalancedList(mcqPool, mcqCount);
                    const pickedSprs = sampleBalancedList(sprPool, sprCount);
                    picked = [...pickedMcqs, ...pickedSprs];
                    if (picked.length < targetCount) {
                        const pickedIds = new Set(picked.map(p => p.external_id));
                        const rem = customPool.filter(q => !pickedIds.has(q.external_id));
                        picked.push(...sampleBalancedList(rem, targetCount - picked.length));
                    }
                } else {
                    picked = sampleBalancedList(customPool, targetCount);
                }
                selectedMetas = sortOfficialSatList(picked.map(q => ({
                    ...q,
                    module: 1,
                    moduleLabel: 'Custom Set',
                    section: 'math'
                })));
            } else {
                // Mixed custom test: RW Section first, Math Section second
                const rwPool = customPool.filter(q => q.subject === 'rw');
                const mathPool = customPool.filter(q => q.subject === 'math');
                const rwCount = Math.ceil(targetCount / 2);
                const mathCount = targetCount - rwCount;

                const rwPicked = sampleBalancedList(rwPool, rwCount).map(q => ({
                    ...q,
                    module: 1,
                    moduleLabel: 'Custom Set (R&W)',
                    section: 'rw'
                }));

                const mathMcqPool = mathPool.filter(q => q.type === 'mcq');
                const mathSprPool = mathPool.filter(q => q.type === 'spr');
                let mathPicked = [];
                if (mathMcqPool.length > 0 && mathSprPool.length > 0) {
                    const sprCount = Math.max(0, Math.round(mathCount * 0.22));
                    const mcqCount = mathCount - sprCount;
                    mathPicked = [
                        ...sampleBalancedList(mathMcqPool, mcqCount),
                        ...sampleBalancedList(mathSprPool, sprCount)
                    ];
                    if (mathPicked.length < mathCount) {
                        const pickedIds = new Set(mathPicked.map(p => p.external_id));
                        const rem = mathPool.filter(q => !pickedIds.has(q.external_id));
                        mathPicked.push(...sampleBalancedList(rem, mathCount - mathPicked.length));
                    }
                } else {
                    mathPicked = sampleBalancedList(mathPool, mathCount);
                }
                const mathTagged = mathPicked.map(q => ({
                    ...q,
                    module: 2,
                    moduleLabel: 'Custom Set (Math)',
                    section: 'math'
                }));

                selectedMetas = sortOfficialSatList([...rwPicked, ...mathTagged]);
            }
        }

        // Hydrate questions in parallel
        let questions = await Promise.all(selectedMetas.map(hydrateQuestionMeta));
        questions = questions.filter(Boolean);

        // Fallback: If any failed to hydrate, pick replacements
        if (questions.length < selectedMetas.length) {
            const existingIds = new Set(questions.map(q => q.external_id));
            const needed = selectedMetas.length - questions.length;
            const fallbackPool = pool.filter(q => !existingIds.has(q.external_id) && (testSubject === 'all' || q.subject === testSubject));
            const replacements = sampleBalancedList(fallbackPool, needed + 5);
            for (const rep of replacements) {
                if (questions.length >= selectedMetas.length) break;
                const h = await hydrateQuestionMeta(rep);
                if (h) questions.push(h);
            }
        }

        // Strictly guarantee official Digital SAT ordering across all items and modules
        if (preset !== 'curated_drill' && preset !== 'drill_91') {
            questions = sortOfficialSatList(questions);
        }

        // Assign 1-indexed numbers
        questions = questions.map((q, idx) => ({ ...q, index: idx + 1 }));

        res.json({
            id: `test_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            title,
            preset,
            subject: testSubject,
            subjectLabel: testSubject === 'rw' ? 'Reading & Writing' : (testSubject === 'math' ? 'Math' : 'Mixed Sections'),
            totalQuestions: questions.length,
            timeLimitMinutes: allottedMinutes,
            timeLimitSeconds: allottedMinutes * 60,
            questions
        });
    } catch (err) {
        console.error('Error generating practice test:', err);
        res.status(500).json({ error: 'Failed to generate practice test.' });
    }
});

// 7. Stats Dashboard Route
app.get(['/stats', '/openboard/sat/stats', '/openboard/stats', '/sat/stats', '/analytics', '/sat/analytics', '/openboard/sat/analytics'], (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'stats.html'));
});

// 7. DMCA & Copyright Policy
app.get(['/dmca', '/openboard/dmca', '/openboard/sat/dmca', '/sat/dmca'], (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'dmca.html'));
});

// OpenBoard Selector Hub
app.get(['/', '/openboard', '/openboard/'], (req, res) => {
    if (req.query.mode === 'test' || req.query.preset) {
        return res.sendFile(path.join(__dirname, 'public', 'index.html'));
    }
    res.sendFile(path.join(__dirname, 'public', 'hub.html'));
});

// Digital SAT SPA Quizzer
app.get(['/openboard/sat', '/openboard/sat/', '/sat', '/sat/'], (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Default fallback
app.use((req, res) => {
    if (req.path.startsWith('/openboard/sat') || req.path.startsWith('/sat')) {
        return res.sendFile(path.join(__dirname, 'public', 'index.html'));
    }
    res.sendFile(path.join(__dirname, 'public', 'hub.html'));
});

loadIndex().then(() => {
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`🚀 OpenBoard (SAT) running on http://0.0.0.0:${PORT}`);
    });
});

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const PDFDocument = require('pdfkit');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.ANTHROPIC_API_KEY;
const DATABASE_URL = process.env.DATABASE_URL;
const ANTHROPIC_VERSION = '2023-06-01';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: /sslmode=require/.test(DATABASE_URL) ? { rejectUnauthorized: false } : false,
    })
  : null;

async function initDb() {
  if (!pool) {
    console.warn('AVISO: DATABASE_URL não definida — histórico e PDF ficam desativados.');
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS diagnosticos (
      id BIGSERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      nome TEXT,
      escritorio TEXT,
      cidade TEXT,
      input JSONB NOT NULL,
      score JSONB,
      result JSONB
    )
  `);
  console.log('Banco de dados pronto (tabela diagnosticos).');
}

function sendJSON(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 2e6) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > limit) req.destroy();
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function requireDb(res) {
  if (!pool) {
    sendJSON(res, 503, { error: { message: 'Banco de dados não configurado (defina DATABASE_URL)' } });
    return false;
  }
  return true;
}

/* ---------------- proxy Anthropic ---------------- */
async function handleProxy(req, res) {
  if (!API_KEY) {
    return sendJSON(res, 500, { error: { message: 'ANTHROPIC_API_KEY não configurada no servidor' } });
  }
  try {
    const body = await readBody(req);
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': API_KEY,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body,
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(text);
  } catch (err) {
    sendJSON(res, 502, { error: { message: 'Falha ao contatar a API da Anthropic: ' + err.message } });
  }
}

/* ---------------- diagnósticos (histórico) ---------------- */
async function handleCreateDiagnostico(req, res) {
  if (!requireDb(res)) return;
  const body = JSON.parse((await readBody(req)) || '{}');
  const { input, score, result } = body;
  if (!input) return sendJSON(res, 400, { error: { message: 'input é obrigatório' } });
  const r = await pool.query(
    `INSERT INTO diagnosticos (nome,escritorio,cidade,input,score,result)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, created_at`,
    [input.nome || null, input.escritorio || null, input.cidade || null, input, score || null, result || null]
  );
  sendJSON(res, 201, { id: String(r.rows[0].id), created_at: r.rows[0].created_at });
}

async function handleUpdateDiagnostico(req, res, id) {
  if (!requireDb(res)) return;
  const body = JSON.parse((await readBody(req)) || '{}');
  const { result, score } = body;
  const r = await pool.query(
    `UPDATE diagnosticos SET result=COALESCE($2,result), score=COALESCE($3,score), updated_at=now()
     WHERE id=$1 RETURNING id`,
    [id, result || null, score || null]
  );
  if (!r.rowCount) return sendJSON(res, 404, { error: { message: 'não encontrado' } });
  sendJSON(res, 200, { ok: true });
}

async function handleListDiagnosticos(req, res) {
  if (!requireDb(res)) return;
  const r = await pool.query(
    `SELECT id, created_at, nome, escritorio, cidade, (score->>'score') AS score
     FROM diagnosticos ORDER BY created_at DESC LIMIT 200`
  );
  sendJSON(res, 200, {
    items: r.rows.map(row => ({
      id: String(row.id),
      created_at: row.created_at,
      nome: row.nome,
      escritorio: row.escritorio,
      cidade: row.cidade,
      score: row.score !== null ? Number(row.score) : null,
    })),
  });
}

async function handleGetDiagnostico(req, res, id) {
  if (!requireDb(res)) return;
  const r = await pool.query(
    `SELECT id, created_at, updated_at, input, score, result FROM diagnosticos WHERE id=$1`,
    [id]
  );
  if (!r.rowCount) return sendJSON(res, 404, { error: { message: 'não encontrado' } });
  const row = r.rows[0];
  sendJSON(res, 200, {
    id: String(row.id),
    created_at: row.created_at,
    updated_at: row.updated_at,
    input: row.input,
    score: row.score,
    result: row.result,
  });
}

/* ---------------- PDF ---------------- */
function slug(s) {
  return String(s || 'carbon-juris')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') || 'carbon-juris';
}

function renderPdf(doc, d, sc, r) {
  d = d || {};
  r = r || {};
  const ink = '#152b22', bronze = '#8a6d3d', dim = '#666666';

  const h1 = t => { doc.fillColor(ink).font('Helvetica-Bold').fontSize(20).text(t); doc.moveDown(0.4); };
  const h2 = t => { doc.moveDown(0.7); doc.fillColor(bronze).font('Helvetica-Bold').fontSize(11).text(t.toUpperCase(), { characterSpacing: 0.6 }); doc.moveDown(0.25); };
  const label = t => { doc.fillColor(ink).font('Helvetica-Bold').fontSize(10).text(t); };
  const p = t => { doc.fillColor(ink).font('Helvetica').fontSize(10.5).text(t || '—', { lineGap: 3 }); };
  const bullets = arr => (arr || []).forEach(t => doc.fillColor(ink).font('Helvetica').fontSize(10.5).text('•  ' + t, { lineGap: 3, indent: 8 }));
  const rule = () => { doc.moveDown(0.3); doc.strokeColor('#dddddd').moveTo(doc.x, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).stroke(); doc.moveDown(0.5); };

  h1(r.titulo || 'Dossiê de Posicionamento');
  doc.fillColor(dim).font('Helvetica').fontSize(9.5).text('Carbon · Juris — Agente de Posicionamento Jurídico');
  if (sc) doc.fillColor(dim).fontSize(9.5).text('Score de posicionamento: ' + Math.round(sc.score) + '/100 — "' + (sc.frase_impacto || '') + '"');
  rule();

  h2('01 · Diagnóstico estratégico');
  p(r.diagnostico?.resumo);
  doc.moveDown(0.3); label('Oportunidades'); bullets(r.diagnostico?.oportunidades);
  doc.moveDown(0.2); label('Riscos'); bullets(r.diagnostico?.riscos);

  h2('02 · Posicionamento');
  p(r.posicionamento?.declaracao);
  doc.moveDown(0.2); label('Território mental'); p(r.posicionamento?.territorio);
  doc.moveDown(0.2); label('O que combatemos'); p(r.posicionamento?.inimigo);

  h2('03 · Bio & apresentação');
  label('Instagram'); p(r.bio?.instagram);
  doc.moveDown(0.2); label('LinkedIn'); p(r.bio?.linkedin);
  doc.moveDown(0.2); label('Apresentação em 1 linha'); p(r.bio?.titulo_profissional);

  h2('04 · Tom de voz');
  p(r.tom_de_voz?.descricao);
  doc.moveDown(0.2); label('Sempre fazemos'); bullets(r.tom_de_voz?.faz);
  doc.moveDown(0.2); label('Nunca fazemos'); bullets(r.tom_de_voz?.nao_faz);

  h2('05 · Pilares de conteúdo');
  (r.pilares || []).forEach(pl => {
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(10.5).text(pl.nome + ' — ' + pl.percentual + '%');
    p(pl.descricao);
    bullets(pl.exemplos);
    doc.moveDown(0.25);
  });

  h2('06 · Canais & frequência');
  (r.canais || []).forEach(c => {
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(10.5).text(c.canal + ' — ' + c.frequencia);
    p(c.papel);
    doc.moveDown(0.25);
  });

  if (Array.isArray(r.calendario) && r.calendario.length) {
    h2('07 · Calendário editorial (2 semanas)');
    r.calendario.forEach(it => {
      p('Sem. ' + it.semana + ' · ' + it.dia + ' · ' + it.canal + '/' + it.formato + ' · ' + it.pilar + ' — ' + it.tema + ' ("' + it.hook + '")');
    });
  }

  if (Array.isArray(r.copys) && r.copys.length) {
    h2('08 · Copys prontas');
    r.copys.forEach(c => {
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(10.5).text('[' + c.canal + ' · ' + c.formato + '] ' + c.titulo);
      p(c.texto);
      doc.moveDown(0.25);
    });
  }

  h2('09 · Conformidade OAB — Provimento 205/2021');
  bullets(r.oab);
}

async function handlePdf(req, res, id) {
  if (!requireDb(res)) return;
  const r = await pool.query(`SELECT input, score, result FROM diagnosticos WHERE id=$1`, [id]);
  if (!r.rowCount) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado');
    return;
  }
  const { input, score, result } = r.rows[0];
  const doc = new PDFDocument({ margin: 54, size: 'A4' });
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="diagnostico-${slug(input?.nome)}.pdf"`,
  });
  doc.pipe(res);
  renderPdf(doc, input, score, result);
  doc.end();
}

/* ---------------- estáticos ---------------- */
function serveStatic(req, res) {
  let reqPath = decodeURIComponent(req.url.split('?')[0]);
  if (reqPath === '/') reqPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, reqPath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Não encontrado');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

/* ---------------- roteamento ---------------- */
const server = http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
    let m;

    if (req.method === 'POST' && url === '/api/messages') return await handleProxy(req, res);
    if (req.method === 'GET' && url === '/health') return sendJSON(res, 200, { ok: true, hasApiKey: !!API_KEY, hasDb: !!pool });

    if (req.method === 'POST' && url === '/api/diagnosticos') return await handleCreateDiagnostico(req, res);
    if (req.method === 'GET' && url === '/api/diagnosticos') return await handleListDiagnosticos(req, res);
    if (req.method === 'GET' && (m = url.match(/^\/api\/diagnosticos\/(\d+)\/pdf$/))) return await handlePdf(req, res, m[1]);
    if (req.method === 'GET' && (m = url.match(/^\/api\/diagnosticos\/(\d+)$/))) return await handleGetDiagnostico(req, res, m[1]);
    if (req.method === 'PUT' && (m = url.match(/^\/api\/diagnosticos\/(\d+)$/))) return await handleUpdateDiagnostico(req, res, m[1]);

    if (req.method === 'GET') return serveStatic(req, res);
    res.writeHead(405);
    res.end('Method Not Allowed');
  } catch (err) {
    console.error(err);
    sendJSON(res, 500, { error: { message: 'Erro interno: ' + err.message } });
  }
});

initDb().catch(err => console.error('Falha ao inicializar o banco de dados:', err.message));

server.listen(PORT, () => {
  console.log(`Carbon Juris rodando em http://localhost:${PORT}`);
  if (!API_KEY) console.warn('AVISO: ANTHROPIC_API_KEY não definida — a geração de conteúdo vai falhar.');
});

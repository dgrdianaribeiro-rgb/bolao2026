import { get, head, put, BlobPreconditionFailedError } from '@vercel/blob';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const PESSOAS = ['mylla', 'rogeanne', 'fabiola', 'carlla', 'suzana', 'wellington', 'cris', 'daniel', 'camila', 'auriany', 'milena', 'leonardo', 'eduardo', 'kelly', 'daiane', 'isabelle', 'jackson', 'jamille', 'natalia', 'paula', 'luiz-henrique', 'diana', 'ruthy'];
const ARQUIVO = 'bolao.json';
const VAZIO = { n: 0, votos: {}, pagos: {}, cfg: { valor: 25, fechado: false }, adm: null };

class Erro extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}
const sha = (t) => createHash('sha256').update(String(t)).digest('hex');
const iguais = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Diz o motivo de uma falha do armazenamento sem expor nada sensível
function motivo(e) {
  if (!process.env.BLOB_STORE_ID && !process.env.BLOB_READ_WRITE_TOKEN) return ['sem-armazenamento', 'Falta conectar o Blob a este projeto na Vercel.'];
  if (/access/i.test(e?.message || '') && /public|private/i.test(e?.message || '')) return ['armazenamento-publico', 'O Blob precisa ser criado com acesso Private.'];
  return [e?.name || 'erro', 'O armazenamento dos votos não respondeu. Tente de novo em instantes.'];
}

// Respostas compactadas chegam com a etiqueta marcada como fraca (W/"..."), que o Blob não aceita
// ao gravar. Por isso pedimos o arquivo sem compactação e limpamos a marca, se ainda vier.
const etiqueta = (e) => String(e || '').replace(/^W\//, '');

async function ler() {
  const r = await get(ARQUIVO, { access: 'private', useCache: false, headers: { 'accept-encoding': 'identity' } });
  if (!r || r.statusCode !== 200) return { dados: structuredClone(VAZIO), etag: null };
  return { dados: await new Response(r.stream).json(), etag: etiqueta(r.blob.etag) };
}

// Grava só se ninguém mudou o arquivo no meio do caminho; se mudou, lê de novo e refaz
async function tentar(fn) {
  for (let i = 0; i < 12; i++) {
    const { dados, etag } = await ler();
    const extra = await fn(dados);
    if (extra?.semGravar) return { dados, extra };
    dados.n++;
    try {
      await put(ARQUIVO, JSON.stringify(dados), {
        access: 'private', contentType: 'application/json', addRandomSuffix: false,
        ...(etag ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: false }),
      });
      return { dados, extra };
    } catch (e) {
      const conflito = e instanceof BlobPreconditionFailedError || (!etag && /already exists/i.test(e.message));
      if (!conflito) throw e;
      if (i > 1) console.warn('conflito', i, etag, (await head(ARQUIVO).catch(() => null))?.etag);
      await new Promise((ok) => setTimeout(ok, 50 + Math.random() * 150 * (i + 1)));
    }
  }
  throw new Erro(503, 'Não consegui salvar agora. Espere um instante e tente de novo.');
}

// Dentro do mesmo servidor, uma gravação espera a outra terminar
let fila = Promise.resolve();
function mudar(fn) {
  const vez = fila.then(() => tentar(fn));
  fila = vez.catch(() => {});
  return vez;
}

// O que o site pode ver: nunca inclui a senha, as sessões nem as chaves dos votos
const publico = (d) => ({
  n: d.n, votos: Object.fromEntries(Object.entries(d.votos).map(([id, v]) => [id, v.nums])),
  pagos: d.pagos, cfg: d.cfg, temSenha: !!d.adm,
});
const json = (corpo, status = 200, cache = 'no-store') =>
  new Response(JSON.stringify(corpo), { status, headers: { 'content-type': 'application/json', 'cache-control': cache } });

const pessoa = (id) => { if (!PESSOAS.includes(id)) throw new Erro(400, 'Nome fora da lista.'); return id; };
const numeros = (v) => {
  if (!Array.isArray(v) || v.length !== 9 || new Set(v).size !== 9 || v.some((x) => !Number.isInteger(x) || x < 1 || x > 60)) throw new Erro(400, 'Escolha 9 números diferentes, de 1 a 60.');
  return [...v].sort((a, b) => a - b);
};

export async function GET() {
  try {
    return json(publico((await ler()).dados), 200, 'public, max-age=0, s-maxage=10, stale-while-revalidate=30');
  } catch (e) {
    console.error(e);
    const [codigo, erro] = motivo(e);
    return json({ erro, codigo }, 500);
  }
}

export async function POST(req) {
  try {
    const b = await req.json().catch(() => ({}));
    const sessao = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
    const { dados, extra } = await mudar((d) => {
      const ehAdm = !!sessao && !!d.adm?.sessoes.includes(sha(sessao));
      const soAdm = () => { if (!ehAdm) throw new Erro(401, 'Entre na área da organizadora.'); };
      const aberta = () => { if (d.cfg.fechado) throw new Erro(409, 'A votação já foi encerrada.'); };
      const dono = (id) => { const v = d.votos[id]; if (v && !ehAdm && !(b.chave && v.chave && iguais(sha(b.chave), v.chave))) throw new Erro(403, 'Este voto já foi registrado. A organizadora pode corrigir.'); };

      if (b.a === 'voto') {
        aberta(); const id = pessoa(b.id), nums = numeros(b.nums); dono(id);
        if (ehAdm) { d.votos[id] = { nums, chave: d.votos[id]?.chave || null }; return {}; }
        const chave = b.chave && d.votos[id] ? b.chave : randomBytes(18).toString('base64url');
        d.votos[id] = { nums, chave: sha(chave) };
        return { chave };
      }
      if (b.a === 'apagar') { aberta(); const id = pessoa(b.id); dono(id); delete d.votos[id]; return {}; }
      if (b.a === 'lote') {
        soAdm(); aberta(); if (!Array.isArray(b.votos) || b.votos.length > PESSOAS.length) throw new Erro(400, 'Lista de votos inválida.');
        for (const v of b.votos) { const id = pessoa(v?.id); d.votos[id] = { nums: numeros(v.nums), chave: d.votos[id]?.chave || null }; }
        return {};
      }
      if (b.a === 'pago') { soAdm(); const id = pessoa(b.id); if (b.pago === true) d.pagos[id] = true; else delete d.pagos[id]; return {}; }
      if (b.a === 'pagos') { soAdm(); if (!Array.isArray(b.ids) || b.ids.length > PESSOAS.length) throw new Erro(400, 'Lista inválida.'); for (const id of b.ids) d.pagos[pessoa(id)] = true; return {}; }
      if (b.a === 'cfg') {
        soAdm(); const valor = Number(b.valor); if (!(valor > 0 && valor <= 10000)) throw new Erro(400, 'Valor inválido.');
        d.cfg = { valor: Math.round(valor * 100) / 100, fechado: b.fechado === true }; return {};
      }
      if (b.a === 'oi') { soAdm(); return { semGravar: true }; }
      if (b.a === 'sair') { soAdm(); d.adm.sessoes = d.adm.sessoes.filter((s) => s !== sha(sessao)); return {}; }
      if (b.a === 'senha') {
        const senha = String(b.senha || ''), agora = Date.now(), nova = randomBytes(24).toString('base64url');
        if (!d.adm) {
          if (senha.length < 8 || senha.length > 200) throw new Erro(400, 'Use pelo menos 8 caracteres.');
          const sal = randomBytes(16).toString('hex');
          d.adm = { sal, hash: scryptSync(senha, sal, 32).toString('hex'), sessoes: [sha(nova)], falhas: 0, ate: 0 };
          return { sessao: nova };
        }
        if (d.adm.ate > agora) throw new Erro(429, 'Muitas tentativas. Espere 10 minutos.');
        if (senha.length > 200 || !iguais(scryptSync(senha, d.adm.sal, 32).toString('hex'), d.adm.hash)) {
          d.adm.falhas++; if (d.adm.falhas >= 8) { d.adm.falhas = 0; d.adm.ate = agora + 600000; }
          return { senhaErrada: true };
        }
        d.adm.falhas = 0; d.adm.sessoes = [...d.adm.sessoes, sha(nova)].slice(-5);
        return { sessao: nova };
      }
      throw new Erro(400, 'Pedido inválido.');
    });
    if (extra.senhaErrada) throw new Erro(403, 'Senha incorreta.');
    return json({ estado: publico(dados), ...(extra.chave && { chave: extra.chave }), ...(extra.sessao && { sessao: extra.sessao }) });
  } catch (e) {
    if (e instanceof Erro) return json({ erro: e.message }, e.status);
    console.error(e);
    const [codigo, erro] = motivo(e);
    return json({ erro: 'Não salvou. ' + erro, codigo }, 500);
  }
}

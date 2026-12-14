import { useEffect, useMemo, useRef, useState } from 'react';
import { readPage, readImage, writePdf, writeImage, pageCount, PageImage, TextItem } from '../engine/pdf';
import { runRequest, renderPreview } from '../engine/agent';
import type { OcrLine } from '../engine/edit';
import type { Box, Raster } from '../engine/raster';
import { replacePicture, type PictureFit } from '../engine/picture';
import type { FontLib } from '../engine/fonts';
import { callClaude, codec, encodeForClaude, inArtifact, initArtifactRuntime, makeLib, ocrPage, ocrRegion, readText, rasterToCanvas, saveFile } from './browser';

type Palette = 'standard' | 'midnatt' | 'elfenben' | 'skiffer';
const PALETTES: { key: Palette; name: string }[] = [
  { key: 'standard', name: 'Standard' }, { key: 'midnatt', name: 'Midnatt – marinblått och guld' },
  { key: 'elfenben', name: 'Elfenben – varmt vitt och vinrött' }, { key: 'skiffer', name: 'Skiffer – grafit och turkos' },
];
function loadPalette(): Palette { try { const p = localStorage.getItem('pdfa-palette') as Palette | null; return PALETTES.some((x) => x.key === p) ? p! : 'standard'; } catch { return 'standard'; } }
function applyPalette(p: Palette) { if (p === 'standard') document.documentElement.removeAttribute('data-palette'); else document.documentElement.setAttribute('data-palette', p); }
applyPalette(loadPalette());
function PaletteSwitch() {
  const [cur, setCur] = useState<Palette>(loadPalette);
  const pick = (p: Palette) => { setCur(p); applyPalette(p); try { localStorage.setItem('pdfa-palette', p); } catch { /* not saved: still applied */ } };
  return (
    <div className="palette" role="group" aria-label="Färgtema">
      {PALETTES.map((x) => <button key={x.key} type="button" className={`sw-${x.key}`} title={x.name} aria-label={x.name} aria-pressed={cur === x.key} onClick={() => pick(x.key)} />)}
    </div>
  );
}

type ModelKey = 'opus' | 'sonnet';
const MODELS: Record<ModelKey, { id: string; name: string; hint: string }> = {
  opus: { id: 'claude-opus-5-5', name: 'Gemini Pro – svår', hint: 'Bäst kvalitet. För stora omskrivningar och knepiga ändringar. Lite långsammare.' },
  sonnet: { id: 'claude-sonnet-5-5', name: 'Gemini Flash – lätt', hint: 'Snabbare och billigare. Räcker för att byta ett ord, ett namn eller en siffra.' },
};
function loadModel(): ModelKey { try { return localStorage.getItem('pdfa-model') === 'sonnet' ? 'sonnet' : 'opus'; } catch { return 'opus'; } }

interface Version {
  clean: Raster; // the page picture with old words removed
  items: TextItem[]; // new words as vector text on top
  preview: Raster; // what it looks like
  label: string;
  ocr?: OcrLine[];
}
interface Msg { role: 'user' | 'assistant' | 'status'; text: string; notes?: string[]; advanced?: string[] }
/** Notes that only say "the engine is not fully sure" (font fit, shrunk text, retries) are not clear faults: they sit behind "Se avancerat resultat". */
const SOFT_NOTE = /typsnittet passar|krympt|krympas|trycktes ihop|Kontrollen är inte nöjd|lades om som hel rad|Rättat efter kontrollen|gjordes om på ett annat sätt|bröts på flera rader|tunnare än|fetare än/i;
function MsgBody({ m }: { m: Msg }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {m.text}
      {m.notes?.length ? <ul>{m.notes.map((n, k) => <li key={k}>{n}</li>)}</ul> : null}
      {m.advanced?.length ? (
        <>
          <button type="button" className="link adv" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Dölj avancerat resultat' : `Se avancerat resultat (${m.advanced.length})`}</button>
          {open && <ul>{m.advanced.map((n, k) => <li key={k}>{n}</li>)}</ul>}
        </>
      ) : null}
    </>
  );
}

const EXAMPLES = ['Byt MARIA till SOFIA överallt', 'Ändra 50 × 60 cm till 60 × 70 cm', 'Ta bort fotnoten längst ner'];

export default function App() {
  const [lib, setLib] = useState<FontLib | null>(null);
  const [file, setFile] = useState<{ name: string; bytes: Uint8Array; image: PageImage } | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [cur, setCur] = useState(0);
  const [view, setView] = useState<'after' | 'before' | 'both'>('after');
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [mark, setMark] = useState<Box | null>(null);
  const [fit, setFit] = useState<PictureFit>('cover');
  const picRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<{ name: string; bytes: Uint8Array; n: number } | null>(null);
  const [model, setModelState] = useState<ModelKey>(loadModel);
  const setModel = (m: ModelKey) => { setModelState(m); try { localStorage.setItem('pdfa-model', m); } catch { /* ignore */ } };

  useEffect(() => {
    initArtifactRuntime().catch(() => false);
    makeLib().then(setLib).catch(() => setError('Kunde inte ladda typsnitten. Ladda om sidan.'));
  }, []);

  const v = versions[cur];
  const prev = versions[Math.max(0, cur - 1)];

  async function open(f: File) {
    setError(null);
    const isImg = /\.(png|jpe?g)$/i.test(f.name);
    if (!/\.pdf$/i.test(f.name) && !isImg) return setError('Välj en PDF, PNG eller JPG.');
    if (f.size > 60 * 1024 * 1024) return setError('Filen är för stor (över 60 MB). Spara en mindre fil och försök igen.');
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (isImg) return openImage(f.name, bytes, /\.png$/i.test(f.name) ? 'image/png' : 'image/jpeg');
    if (String.fromCharCode(...bytes.subarray(0, 1024)).indexOf('%PDF') < 0) return setError('Filen är inte en PDF. Välj en PDF-fil.');
    let n = 1;
    try { n = await pageCount(bytes); } catch { /* readPage gives the clear message */ }
    if (n > 1) { setPick({ name: f.name, bytes, n }); return; }
    await openPage(f.name, bytes, 0);
  }

  async function openImage(fileName: string, bytes: Uint8Array, mime: string) {
    return openPage(fileName, bytes, 0, () => readImage(bytes, mime, codec));
  }

  async function openPage(fileName: string, bytes: Uint8Array, pageIndex: number, reader?: () => Promise<{ image: PageImage; raster: Raster }>) {
    setPick(null);
    setBusy('Öppnar filen …');
    try {
      const { image, raster } = await (reader ? reader() : readPage(bytes, codec, pageIndex));
      const first: Version = { clean: raster, items: [], preview: raster, label: 'Original' };
      setFile({ name: fileName.replace(/\.(pdf|png|jpe?g)$/i, ''), bytes, image });
      setVersions([first]); setCur(0); setMsgs([]); setMark(null);
      first.ocr = await ocrPage(raster, setBusy);
      setVersions([{ ...first }]);
      const extra = [
        image.pageCount > 1 ? `Du ändrar sida ${pageIndex + 1} av ${image.pageCount}. De andra sidorna följer med orörda.` : '',
        image.mode === 'render' && (image.ppi ?? 300) < 200 ? 'Sidan är mycket stor, så ny text sätts som skarp text (inte som bild).' : '',
        image.reason === 'text' ? 'Den här PDF:en har riktig text. Bara det du ändrar läggs ovanpå sidan, resten av PDF:en är orörd.' : '',
        image.mode === 'image' ? `Bilden sparas som ${image.format === 'png' ? 'PNG' : 'JPG'} igen när du laddar ner.` : '',
      ].filter(Boolean).join(' ');
      setMsgs([{ role: 'assistant', text: `Klart! Skriv vad du vill ändra. Du kan också dra en ruta på sidan för att visa exakt var. Vill du sätta in en bild: dra en ruta där den ska sitta och tryck Ctrl+V.${extra ? '\n\n' + extra : ''}` }]);
    } catch (e: any) {
      setError(e?.message || 'Kunde inte öppna PDF:en.');
      setFile(null);
    }
    setBusy(null);
  }

  async function send(text: string) {
    if (!lib || !v || !text.trim() || busy) return;
    setError(null);
    const history = msgs.filter((m) => m.role !== 'status').slice(-6).map((m) => ({ role: m.role as 'user' | 'assistant', text: (m.notes?.length || m.advanced?.length) ? `${m.text}\n${[...(m.notes ?? []), ...(m.advanced ?? [])].join('\n')}` : m.text }));
    setMsgs((m) => [...m, { role: 'user', text }]);
    setInput('');
    try {
      let ocr = v.ocr;
      if (!ocr) { ocr = await ocrPage(v.preview, setBusy); v.ocr = ocr; }
      setBusy('AI läser sidan …');
      const res = await runRequest({
        lib, model: MODELS[model].id, effort: 'medium', compact: true, allowPictures: import.meta.env.VITE_ALLOW_PICTURE_EDITS === '1', vectorOnly: file!.image.mode === 'render' && (file!.image.ppi ?? 300) < 200,
        claude: callClaude,
        encode: encodeForClaude,
        ocrRegion: (b) => ocrRegion(v.preview, b),
        readBack: readText,
        log: (s) => { if (!s.startsWith('  ')) setBusy(s); },
      }, v.preview, ocr, { instruction: text, mark: mark ?? undefined, history }, v.clean, v.items);
      if (res.question) {
        setMsgs((m) => [...m, { role: 'assistant', text: res.question! }]);
      } else if (res.applied) {
        setBusy('Gör förhandsvisningen …');
        const preview = await renderPreview({ lib }, res.applied, v.clean.w, v.clean.h);
        const nv: Version = { clean: res.applied.raster, items: res.applied.items, preview, label: text.slice(0, 40) };
        const list = [...versions.slice(0, cur + 1), nv];
        setVersions(list); setCur(list.length - 1); setView('after'); setMark(null);
        const warn = res.notes.filter((n) => /krympt|får inte|Rättat|Att titta|gjordes inte/i.test(n));
        setMsgs((m) => [...m, { role: 'assistant', text: `${res.summary || 'Klart.'} (${Math.round(res.usage.ms / 1000)} s)`, notes: warn.filter((n) => !SOFT_NOTE.test(n)), advanced: warn.filter((n) => SOFT_NOTE.test(n)) }]);
      }
    } catch (e: any) {
      console.error(e);
      const raw = String(e?.message ?? '');
      const swedish = /[åäöÅÄÖ]/.test(raw) || /^(Claude|AI|API|Du |Dagens|Många|Kunde|Hittade|Planen|Bilderna|Felaktig)/.test(raw);
      setError(swedish ? raw : 'Något gick fel i bildbehandlingen. Försök igen, beskriv ändringen på ett annat sätt, eller dra en ruta runt det du menar.');
    }
    setBusy(null);
  }

  /** Swap the picture inside the marked box for a picture file (no AI). */
  async function swapPicture(f: File, label?: string) {
    if (!lib || !v || !mark || busy) return;
    setError(null); setBusy('Byter bilden …');
    try {
      const mime = /^image\//.test(f.type) ? f.type : /\.png$/i.test(f.name) ? 'image/png' : 'image/jpeg';
      const dec: any = await codec.decodeImage(new Uint8Array(await f.arrayBuffer()), mime);
      if (dec.w * dec.h > 40e6) throw new Error('Bilden är för stor (över 40 megapixel). Spara en mindre version och försök igen.');
      const pic = dec.rgba ? { w: dec.w, h: dec.h, data: dec.rgba } : dec;
      const r = await replacePicture(lib, v.clean, mark, pic, fit);
      const preview = await renderPreview({ lib }, { raster: r.raster, items: v.items } as any, v.clean.w, v.clean.h);
      const nv: Version = { clean: r.raster, items: v.items, preview, label: 'Bytte bild', ocr: v.ocr };
      const list = [...versions.slice(0, cur + 1), nv];
      setVersions(list); setCur(list.length - 1); setView('after'); setMark(null);
      setMsgs((m) => [...m, { role: 'user', text: `Byt bilden i rutan till ${label ?? f.name}` }, { role: 'assistant', text: 'Klart, bilden är bytt.', notes: r.soft ? ['Att titta på: Den nya bilden är liten och blev förstorad, så den kan se suddig ut. Använd gärna en bild med högre upplösning.'] : undefined }]);
    } catch (e: any) {
      console.error(e);
      setError(/[åäöÅÄÖ]/.test(String(e?.message ?? '')) ? String(e.message) : 'Bilden gick inte att byta. Kontrollera att filen är en PNG eller JPG och försök igen.');
    }
    setBusy(null);
  }

  /** A picture copied to the clipboard (Ctrl+V, or the button): it goes into the marked box. */
  function pastePicture(f: File) {
    if (!file || !v || busy) return;
    if (!mark) {
      setMsgs((m) => [...m, { role: 'assistant', text: 'Dra först en ruta på sidan där bilden ska sitta, och klistra sedan in bilden igen (Ctrl+V).' }]);
      return;
    }
    void swapPicture(f, 'bild från urklipp');
  }
  const pasteRef = useRef(pastePicture);
  pasteRef.current = pastePicture;
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const it = [...(e.clipboardData?.items ?? [])].find((x) => x.kind === 'file' && /^image\//.test(x.type));
      const f = it?.getAsFile();
      if (!f) return; // text on the clipboard: pasted as usual
      e.preventDefault();
      pasteRef.current(f);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);
  async function pasteFromClipboard() {
    try {
      for (const it of await navigator.clipboard.read()) {
        const t = it.types.find((x) => x.startsWith('image/'));
        if (t) { pastePicture(new File([await it.getType(t)], 'urklipp.' + t.split('/')[1], { type: t })); return; }
      }
      setError('Det finns ingen bild i urklipp. Kopiera en bild först (högerklicka på bilden och välj Kopiera bild) och försök igen.');
    } catch {
      setError('Webbläsaren tillät inte att läsa urklipp. Klicka på sidan och tryck Ctrl+V i stället.');
    }
  }

  async function download(i = cur) {
    if (!file || !lib) return;
    const ver = versions[i];
    setBusy('Skapar filen …');
    try {
      const im = file.image;
      if (i === 0) {
        // the original: hand back the exact file that was opened, untouched
        const ext = im.mode === 'image' ? (im.format === 'png' ? 'png' : 'jpg') : 'pdf';
        await saveFile(`${file.name}.${ext}`, file.bytes, im.mode === 'image' ? (im.format === 'png' ? 'image/png' : 'image/jpeg') : 'application/pdf');
      } else if (im.mode === 'image') {
        const ext = im.format === 'png' ? 'png' : 'jpg';
        const out = await writeImage(im, ver.clean, ver.items, lib, codec, (a) => renderPreview({ lib }, a as any, im.w, im.h));
        await saveFile(i === 0 ? `${file.name}.${ext}` : `${file.name}-andrad-${i}.${ext}`, out, im.format === 'png' ? 'image/png' : 'image/jpeg');
      } else {
        const pdf = await writePdf(file.bytes, im, ver.clean, ver.items, lib, codec, versions[0].clean);
        await saveFile(i === 0 ? `${file.name}.pdf` : `${file.name}-andrad-${i}.pdf`, pdf, 'application/pdf');
      }
    } catch (e: any) {
      if (e?.code !== 'cancelled' && e?.code !== 'declined') setError(e?.message || 'Kunde inte skapa PDF:en.');
    }
    setBusy(null);
  }

  if (!file || !v)
    return (
      <div className="start">
        <PaletteSwitch />
        <h1>PDF-ändraren</h1>
        <p>Ändra text i dina etiketter och förpackningar. Ladda upp PDF:en eller bilden så börjar vi.</p>
        <label className={`drop ${busy ? 'busy' : ''}`}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) open(f); }}>
          <input type="file" accept="application/pdf,image/png,image/jpeg" onChange={(e) => { const f = e.target.files?.[0]; if (f) open(f); }} disabled={!!busy || !lib} />
          <strong>{busy ?? (lib ? 'Släpp filen här (PDF, PNG eller JPG) eller klicka för att välja' : 'Laddar …')}</strong>
        </label>
        {pick && (
          <div className="pagepick">
            <p>PDF:en har {pick.n} sidor. Vilken sida vill du ändra?</p>
            {pick.n <= 40
              ? <div>{Array.from({ length: pick.n }, (_, i) => <button key={i} onClick={() => openPage(pick.name, pick.bytes, i)}>Sida {i + 1}</button>)}</div>
              : <select aria-label="Välj sida" defaultValue="" onChange={(e) => e.target.value && openPage(pick.name, pick.bytes, Number(e.target.value))}>
                  <option value="" disabled>Välj sida (1–{pick.n})</option>
                  {Array.from({ length: pick.n }, (_, i) => <option key={i} value={i}>Sida {i + 1}</option>)}
                </select>}
          </div>
        )}
        <ModelPick model={model} setModel={setModel} disabled={!!busy} />
        {error && <div className="error" role="alert">{error}</div>}
      </div>
    );

  return (
    <div className="app">
      <header>
        <h1>PDF-ändraren</h1>
        <PaletteSwitch />
        <span className="fname">{file.name}.{file.image.mode === 'image' ? (file.image.format === 'png' ? 'png' : 'jpg') : 'pdf'}</span>
        <div className="seg" role="tablist">
          {(['after', 'before', 'both'] as const).map((k) => (
            <button key={k} role="tab" aria-selected={view === k} className={view === k ? 'on' : ''} onClick={() => setView(k)} disabled={cur === 0 && k !== 'after'}>
              {k === 'after' ? 'Efter' : k === 'before' ? 'Före' : 'Sida vid sida'}
            </button>
          ))}
        </div>
        <button onClick={() => setCur(Math.max(0, cur - 1))} disabled={cur === 0 || !!busy}>Ångra</button>
        <select value={cur} onChange={(e) => setCur(Number(e.target.value))} disabled={!!busy} aria-label="Version">
          {versions.map((x, i) => <option key={i} value={i}>{i === 0 ? 'Original' : `Version ${i}: ${x.label}`}</option>)}
        </select>
        <button className="primary" onClick={() => download()} disabled={!!busy}>{file.image.mode === 'image' ? 'Ladda ner bild' : 'Ladda ner PDF'}</button>
        <button className="link" onClick={() => { setFile(null); setVersions([]); }} disabled={!!busy}>Ny fil</button>
      </header>
      <main>
        <section className={`pages ${view}`}>
          {(view === 'before' || view === 'both') && <Page raster={prev.preview} caption="Före" />}
          {(view === 'after' || view === 'both') && <Page raster={v.preview} caption={view === 'both' ? 'Efter' : undefined} mark={mark} onMark={busy ? undefined : setMark} />}
        </section>
        <aside className="chat">
          <div className="msgs">
            {msgs.map((m, i) => (
              <div key={i} className={`msg ${m.role}`}>
                <MsgBody m={m} />
              </div>
            ))}
            {busy && <div className="msg status"><span className="dot" /> {busy}</div>}
            {error && <div className="error" role="alert">{error}</div>}
          </div>
          <ModelPick model={model} setModel={setModel} disabled={!!busy} compact />
          {mark && (
            <div className="markinfo">
              Markerat område används.{' '}
              <button className="link" disabled={!!busy} onClick={() => picRef.current?.click()}>Byt bild i rutan …</button>{' '}
              <button className="link" disabled={!!busy} onClick={() => void pasteFromClipboard()} title="Eller tryck Ctrl+V">Klistra in bild</button>{' '}
              <select aria-label="Hur den nya bilden placeras" value={fit} onChange={(e) => setFit(e.target.value as PictureFit)}>
                <option value="cover">Fyll rutan</option>
                <option value="contain">Passa in hela bilden</option>
              </select>{' '}
              <button className="link" onClick={() => setMark(null)}>Ta bort markeringen</button>
              <input ref={picRef} type="file" accept="image/png,image/jpeg" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void swapPicture(f); }} />
            </div>
          )}
          <form onSubmit={(e) => { e.preventDefault(); send(input); }}>
            <textarea id="msg" value={input} onChange={(e) => setInput(e.target.value)} placeholder="Vad vill du ändra?" rows={3}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input); } }} disabled={!!busy} />
            <button className="primary" type="submit" disabled={!!busy || !input.trim()}>Skicka</button>
          </form>
          {versions.length === 1 && <div className="examples">{EXAMPLES.map((x) => <button key={x} onClick={() => setInput(x)} disabled={!!busy}>{x}</button>)}</div>}
        </aside>
      </main>
    </div>
  );
}

function ModelPick({ model, setModel, disabled, compact }: { model: ModelKey; setModel: (m: ModelKey) => void; disabled?: boolean; compact?: boolean }) {
  return (
    <div className={`modelpick ${compact ? 'compact' : ''}`}>
      <span className="mp-label" id="mp-label">AI-modell</span>
      <div className="seg" role="radiogroup" aria-labelledby="mp-label">
        {(Object.keys(MODELS) as ModelKey[]).map((k) => (
          <button key={k} type="button" role="radio" aria-checked={model === k} className={model === k ? 'on' : ''} onClick={() => setModel(k)} disabled={disabled}>
            {MODELS[k].name}
          </button>
        ))}
      </div>
      <p className="mp-hint">{MODELS[model].hint}</p>
    </div>
  );
}

function Page({ raster, caption, mark, onMark }: { raster: Raster; caption?: string; mark?: Box | null; onMark?: (b: Box | null) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const canvas = useMemo(() => rasterToCanvas(raster), [raster]);
  const [drag, setDrag] = useState<{ x: number; y: number; x2: number; y2: number } | null>(null);
  useEffect(() => {
    const el = ref.current?.querySelector('.cv');
    if (el) { el.innerHTML = ''; canvas.style.width = '100%'; canvas.style.height = 'auto'; canvas.style.display = 'block'; el.appendChild(canvas); }
  }, [canvas]);
  const lastPt = useRef<{ x: number; y: number } | null>(null); // where the pointer is on screen (kept while marking)
  const toImgAt = (cx: number, cy: number) => {
    const r = ref.current!.querySelector('.cv')!.getBoundingClientRect();
    const clamp = (v: number, hi: number) => Math.max(0, Math.min(hi, v));
    return { x: clamp(((cx - r.left) / r.width) * raster.w, raster.w), y: clamp(((cy - r.top) / r.height) * raster.h, raster.h) };
  };
  const toImg = (e: React.PointerEvent) => { lastPt.current = { x: e.clientX, y: e.clientY }; return toImgAt(e.clientX, e.clientY); };
  // Marking something bigger than what is on screen: the page scrolls by itself when the pointer is held near
  // (or past) an edge of the page area, and the box follows (it is also kept right when the wheel scrolls).
  const dragging = !!drag;
  useEffect(() => {
    if (!dragging) return;
    const box = ref.current?.closest('.pages') as HTMLElement | null;
    if (!box) return;
    let raf = 0;
    const follow = () => { const pt = lastPt.current; if (!pt) return; const q = toImgAt(pt.x, pt.y); setDrag((d) => (d ? { ...d, x2: q.x, y2: q.y } : d)); };
    const EDGE = 56, MAX = 34;
    const speed = (depth: number) => Math.round(Math.min(MAX, 4 + (Math.min(depth, EDGE * 1.5) / EDGE) * MAX));
    const tick = () => {
      const pt = lastPt.current;
      if (pt) {
        const r = box.getBoundingClientRect();
        let dx = 0, dy = 0;
        if (pt.y > r.bottom - EDGE) dy = speed(pt.y - (r.bottom - EDGE)); else if (pt.y < r.top + EDGE) dy = -speed(r.top + EDGE - pt.y);
        if (pt.x > r.right - EDGE) dx = speed(pt.x - (r.right - EDGE)); else if (pt.x < r.left + EDGE) dx = -speed(r.left + EDGE - pt.x);
        if (dx || dy) { box.scrollLeft += dx; box.scrollTop += dy; follow(); }
      }
      raf = requestAnimationFrame(tick);
    };
    box.addEventListener('scroll', follow, { passive: true });
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); box.removeEventListener('scroll', follow); };
  }, [dragging, raster]);
  const box = drag ? { x0: Math.min(drag.x, drag.x2), y0: Math.min(drag.y, drag.y2), x1: Math.max(drag.x, drag.x2), y1: Math.max(drag.y, drag.y2) } : mark;
  const pct = (b: Box) => ({ left: `${(b.x0 / raster.w) * 100}%`, top: `${(b.y0 / raster.h) * 100}%`, width: `${((b.x1 - b.x0) / raster.w) * 100}%`, height: `${((b.y1 - b.y0) / raster.h) * 100}%` });
  return (
    <figure ref={ref}>
      {caption && <figcaption>{caption}</figcaption>}
      <div className={`stage ${onMark ? 'markable' : ''}`}
        onPointerDown={onMark ? (e) => { (e.target as Element).setPointerCapture?.(e.pointerId); const p = toImg(e); setDrag({ x: p.x, y: p.y, x2: p.x, y2: p.y }); } : undefined}
        onPointerMove={drag ? (e) => { const p = toImg(e); setDrag((d) => (d ? { ...d, x2: p.x, y2: p.y } : d)); } : undefined}
        onPointerUp={drag ? () => { const b = box!; setDrag(null); onMark?.(b.x1 - b.x0 > 6 && b.y1 - b.y0 > 6 ? b : null); } : undefined}>
        <div className="cv" />
        {box && <div className="mark" style={pct(box)} />}
      </div>
    </figure>
  );
}

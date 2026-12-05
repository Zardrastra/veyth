import { useId, useMemo, useState } from "react";
import { encode } from "uqr";
import {
  CopyButton,
  Panel,
  PasteButton,
  Segmented,
  ShareButton,
  Toggle,
  ToolHeader,
  VeyStatus,
  btn,
  btnSm,
  fieldCls,
} from "../../components/ui";
import { useHashState } from "../../lib/share";
import { useFlash } from "../../lib/useFlash";

type Mode = "text" | "wifi" | "vcard" | "sepa";
type Ecc = "L" | "M" | "Q" | "H";
type WifiSec = "WPA" | "WEP" | "nopass";
type QuietZone = "2" | "4";
type PngSize = "512" | "1024" | "2048";

const HEX_RE = /^#[0-9a-f]{6}$/i;
const SAFE_COLOR = (v: string, fallback: string) => (HEX_RE.test(v) ? v.toLowerCase() : fallback);

const PRESETS = [
  { name: "Classic", fg: "#000000", bg: "#ffffff" },
  { name: "Veyth", fg: "#0a0a0a", bg: "#c8ff00" },
  { name: "Slate", fg: "#0f172a", bg: "#f8fafc" },
] as const;

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-[var(--color-accent)] focus-visible:outline-offset-2";

const singleLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
const escWifi = (s: string) => singleLine(s).replace(/[\\;,:"]/g, "\\$&");
const escVcard = (s: string) => singleLine(s).replace(/([\\,;])/g, "\\$1");

function normalizeIban(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase();
}

function validateIban(raw: string): string | null {
  const iban = normalizeIban(raw);
  if (!iban) return "Enter an IBAN (e.g. DE89370400440532013000).";
  if (iban.length < 15 || iban.length > 34) return "IBAN must be 15–34 characters.";
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) {
    return "IBAN must start with a 2-letter country code, 2 check digits, and alphanumeric BBAN.";
  }
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    if (code >= 48 && code <= 57) {
      rem = (rem * 10 + (code - 48)) % 97;
    } else {
      const val = code - 55; // A=10 .. Z=35
      rem = (rem * 100 + val) % 97;
    }
  }
  return rem === 1 ? null : "IBAN check digits don't match (mod-97 check failed).";
}

function validateBic(raw: string): string | null {
  const bic = raw.replace(/\s+/g, "").toUpperCase();
  if (!bic) return null;
  if (!/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(bic)) {
    return "BIC must be 8 or 11 characters (e.g. COBADEFFXXX).";
  }
  return null;
}

function parseSepaAmount(raw: string): { formatted: string; error: string | null } {
  const cleaned = raw.trim().replace(",", ".");
  if (!cleaned) return { formatted: "", error: null };
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(cleaned)) {
    return { formatted: "", error: "Enter a valid EUR amount up to 2 decimal places (e.g. 12.50)." };
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0.01 || num > 999999999.99) {
    return { formatted: "", error: "Amount must be between €0.01 and €999,999,999.99." };
  }
  return { formatted: `EUR${num.toFixed(2)}`, error: null };
}

function relativeLuminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

type Run = { x: number; y: number; len: number };

function extractRuns(matrix: boolean[][]): { runs: Run[]; pathD: string } {
  const runs: Run[] = [];
  const parts: string[] = [];
  for (let y = 0; y < matrix.length; y++) {
    const row = matrix[y];
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < row.length && row[x]) x++;
      const len = x - start;
      runs.push({ x: start, y, len });
      parts.push(`M${start} ${y}h${len}v1h-${len}z`);
    }
  }
  return { runs, pathD: parts.join("") };
}

function renderPngBlob(
  size: number,
  runs: Run[],
  fg: string,
  bg: string,
  targetPx: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = targetPx;
    canvas.height = targetPx;
    const ctx = canvas.getContext("2d");
    if (!ctx) return reject(new Error("Canvas 2D context unavailable"));

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, targetPx, targetPx);

    const scale = Math.max(1, Math.floor(targetPx / size));
    const offset = Math.floor((targetPx - scale * size) / 2);

    ctx.fillStyle = fg;
    for (const r of runs) {
      ctx.fillRect(offset + r.x * scale, offset + r.y * scale, r.len * scale, scale);
    }

    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Failed to encode PNG"))),
      "image/png",
    );
  });
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Field({
  id,
  label,
  required,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  hint?: string;
  error?: string | null;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-mono text-[var(--color-muted)] uppercase tracking-wide">
        {label}
        {required && (
          <span className="ml-1 text-[var(--color-accent)]" aria-hidden="true">
            *
          </span>
        )}
      </label>
      {children}
      {error ? (
        <p id={`${id}-err`} className="text-xs text-red-300" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-zinc-500">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export default function QrTool() {
  const baseId = useId();
  const [mode, setMode] = useState<Mode>("text");

  // URL / Text state (shareable via URL fragment)
  const [text, setText] = useHashState("v", "https://veyth.eu");
  const [eccParam, setEccParam] = useHashState("ecc", "M");
  const [fgParam, setFgParam] = useHashState("fg", "#000000");
  const [bgParam, setBgParam] = useHashState("bg", "#ffffff");
  const [quietParam, setQuietParam] = useState<QuietZone>("4");
  const [pngSize, setPngSize] = useState<PngSize>("1024");

  // Wi-Fi state (kept out of URL hash for privacy)
  const [ssid, setSsid] = useState("");
  const [wifiSec, setWifiSec] = useState<WifiSec>("WPA");
  const [wifiPass, setWifiPass] = useState("");
  const [showWifiPass, setShowWifiPass] = useState(false);
  const [wifiHidden, setWifiHidden] = useState(false);

  // Contact (vCard) state
  const [vcName, setVcName] = useState("");
  const [vcPhone, setVcPhone] = useState("");
  const [vcEmail, setVcEmail] = useState("");
  const [vcOrg, setVcOrg] = useState("");
  const [vcUrl, setVcUrl] = useState("");

  // SEPA / EPC069-12 state (kept out of URL hash for privacy)
  const [sepaName, setSepaName] = useState("");
  const [sepaIban, setSepaIban] = useState("");
  const [sepaBic, setSepaBic] = useState("");
  const [sepaAmount, setSepaAmount] = useState("");
  const [sepaRef, setSepaRef] = useState("");
  const [touched, setTouched] = useState<Record<string, boolean>>({});

  const [pngFlash, flashPng] = useFlash(1800);
  const [exportErr, setExportErr] = useState("");

  const ecc: Ecc = eccParam === "L" || eccParam === "M" || eccParam === "Q" || eccParam === "H" ? eccParam : "M";
  const effectiveEcc: Ecc = mode === "sepa" ? "M" : ecc;
  const fg = SAFE_COLOR(fgParam, "#000000");
  const bg = SAFE_COLOR(bgParam, "#ffffff");
  const border = quietParam === "2" ? 2 : 4;

  const touch = (k: string) => setTouched((prev) => ({ ...prev, [k]: true }));

  const sepaIbanErr = useMemo(() => (touched.iban ? validateIban(sepaIban) : null), [sepaIban, touched.iban]);
  const sepaBicErr = useMemo(() => (touched.bic ? validateBic(sepaBic) : null), [sepaBic, touched.bic]);
  const sepaAmountParsed = useMemo(() => parseSepaAmount(sepaAmount), [sepaAmount]);
  const sepaAmountErr = touched.amount ? sepaAmountParsed.error : null;
  const sepaNameErr =
    touched.sepaName && !singleLine(sepaName) ? "Enter the recipient's name (max 70 characters)." : null;

  const built = useMemo((): { payload: string; issue: string | null } => {
    if (mode === "text") {
      return text.trim() ? { payload: text, issue: null } : { payload: "", issue: null };
    }
    if (mode === "wifi") {
      const cleanSsid = singleLine(ssid);
      if (!cleanSsid) return { payload: "", issue: "Enter a Wi-Fi network name (SSID) to generate a QR code." };
      if (wifiSec !== "nopass" && !wifiPass) {
        return { payload: "", issue: "Enter the Wi-Fi password, or switch Security to Open." };
      }
      const parts = [`WIFI:T:${wifiSec};`, `S:${escWifi(cleanSsid)};`];
      if (wifiSec !== "nopass") parts.push(`P:${escWifi(wifiPass)};`);
      if (wifiHidden) parts.push("H:true;");
      parts.push(";");
      return { payload: parts.join(""), issue: null };
    }
    if (mode === "vcard") {
      const fn = singleLine(vcName);
      const tel = singleLine(vcPhone);
      const email = singleLine(vcEmail);
      const org = singleLine(vcOrg);
      const url = singleLine(vcUrl);
      if (!fn && !tel && !email && !org && !url) {
        return { payload: "", issue: "Fill in at least a name, phone number, or email." };
      }
      const lines = ["BEGIN:VCARD", "VERSION:3.0"];
      if (fn) {
        lines.push(`FN:${escVcard(fn)}`);
        lines.push(`N:;${escVcard(fn)};;;`);
      }
      if (org) lines.push(`ORG:${escVcard(org)}`);
      if (tel) lines.push(`TEL;TYPE=CELL:${tel}`);
      if (email) lines.push(`EMAIL:${email}`);
      if (url) lines.push(`URL:${url}`);
      lines.push("END:VCARD");
      return { payload: lines.join("\n"), issue: null };
    }
    // SEPA / EPC069-12 v002
    const name = singleLine(sepaName).slice(0, 70);
    const iban = normalizeIban(sepaIban);
    const bic = sepaBic.replace(/\s+/g, "").toUpperCase();
    const ref = singleLine(sepaRef).slice(0, 140);
    if (!name && !iban) {
      return { payload: "", issue: "Enter recipient name and IBAN to generate a SEPA payment QR." };
    }
    if (!name) return { payload: "", issue: "Recipient name is required for EPC SEPA QR codes." };
    const ibanProblem = validateIban(iban);
    if (ibanProblem) return { payload: "", issue: ibanProblem };
    const bicProblem = validateBic(bic);
    if (bicProblem) return { payload: "", issue: bicProblem };
    if (sepaAmountParsed.error) return { payload: "", issue: sepaAmountParsed.error };

    const epcLines = [
      "BCD",
      "002",
      "1",
      "SCT",
      bic,
      name,
      iban,
      sepaAmountParsed.formatted,
      "",
      "",
      ref,
    ];
    while (epcLines.length > 7 && epcLines[epcLines.length - 1] === "") {
      epcLines.pop();
    }
    return { payload: epcLines.join("\n"), issue: null };
  }, [mode, text, ssid, wifiSec, wifiPass, wifiHidden, vcName, vcPhone, vcEmail, vcOrg, vcUrl, sepaName, sepaIban, sepaBic, sepaAmountParsed, sepaRef]);

  const encoded = useMemo(() => {
    if (!built.payload) return { ok: false as const, error: built.issue ?? "" };
    try {
      const qr = encode(built.payload, { ecc: effectiveEcc, border });
      const { runs, pathD } = extractRuns(qr.data);
      const byteLength = new TextEncoder().encode(built.payload).length;
      return { ok: true as const, size: qr.size, runs, pathD, byteLength };
    } catch (e) {
      const msg = (e as Error).message || "Payload is too large for a QR code.";
      return { ok: false as const, error: msg.includes("too long") || msg.includes("overflow") ? "Input is too long for a QR code — try shortening it or lowering error correction." : msg };
    }
  }, [built, effectiveEcc, border]);

  const svgMarkup = useMemo(() => {
    if (!encoded.ok) return "";
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${encoded.size} ${encoded.size}" width="512" height="512" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="${bg}"/><path d="${encoded.pathD}" fill="${fg}"/></svg>`;
  }, [encoded, fg, bg]);

  const contrast = useMemo(() => contrastRatio(fg, bg), [fg, bg]);
  const inverted = useMemo(() => relativeLuminance(fg) > relativeLuminance(bg), [fg, bg]);

  async function handleDownloadPng() {
    if (!encoded.ok) return;
    setExportErr("");
    try {
      const blob = await renderPngBlob(encoded.size, encoded.runs, fg, bg, Number(pngSize));
      downloadBlob(blob, `veyth-qr-${mode}.png`);
    } catch (e) {
      setExportErr((e as Error).message);
    }
  }

  function handleDownloadSvg() {
    if (!svgMarkup) return;
    setExportErr("");
    const blob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
    downloadBlob(blob, `veyth-qr-${mode}.svg`);
  }

  async function handleCopyPng() {
    if (!encoded.ok) return;
    setExportErr("");
    try {
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        flashPng("Not supported");
        return;
      }
      const blob = await renderPngBlob(encoded.size, encoded.runs, fg, bg, Number(pngSize));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      flashPng("Copied PNG ✓");
    } catch {
      flashPng("Copy failed");
    }
  }

  const inputCls = `${fieldCls} w-full ${FOCUS_RING}`;

  return (
    <div className="space-y-4">
      <ToolHeader>
        {mode === "text" && <ShareButton params={{ v: text, ecc: effectiveEcc, fg, bg }} />}
      </ToolHeader>

      <div className="flex flex-wrap gap-x-5 gap-y-3 items-center">
        <Segmented
          label="Type"
          options={[
            { value: "text", label: "URL / Text" },
            { value: "wifi", label: "Wi-Fi" },
            { value: "vcard", label: "Contact" },
            { value: "sepa", label: "SEPA Pay" },
          ]}
          value={mode}
          onChange={setMode}
        />

        <div className={mode === "sepa" ? "opacity-60 pointer-events-none" : ""} title={mode === "sepa" ? "EPC SEPA standard requires error correction M" : undefined}>
          <Segmented
            label={mode === "sepa" ? "Error correction (M for SEPA)" : "Error correction"}
            options={[
              { value: "L", label: "L · 7%", title: "Smallest QR, 7% recovery" },
              { value: "M", label: "M · 15%", title: "Balanced default, 15% recovery" },
              { value: "Q", label: "Q · 25%", title: "High resilience, 25% recovery" },
              { value: "H", label: "H · 30%", title: "Maximum resilience, 30% recovery" },
            ]}
            value={effectiveEcc}
            onChange={setEccParam}
            size="sm"
          />
        </div>
      </div>

      {!built.payload ? (
        <VeyStatus mood={built.issue ? "idle" : "idle"}>
          {built.issue ?? "Enter a URL or text to generate a static QR code — never expires, no redirects."}
        </VeyStatus>
      ) : !encoded.ok ? (
        <VeyStatus mood="oops">{encoded.error}</VeyStatus>
      ) : inverted ? (
        <VeyStatus mood="oops">
          Foreground is lighter than background — some phone cameras fail to scan inverted QR codes.
        </VeyStatus>
      ) : contrast < 4.5 ? (
        <VeyStatus mood="oops">
          Low contrast ({contrast.toFixed(1)}:1) — use a darker foreground or lighter background for reliable scanning.
        </VeyStatus>
      ) : (
        <VeyStatus mood="happy">
          {encoded.size}×{encoded.size} modules · ECC {effectiveEcc} · {encoded.byteLength} bytes · Static QR · never expires
        </VeyStatus>
      )}

      <div className="grid lg:grid-cols-[1.1fr_0.9fr] gap-5 items-start">
        {/* Left: Mode-specific input form + styling controls */}
        <div className="space-y-4">
          {mode === "text" && (
            <Panel
              label="Content"
              meta="URL, text, deep link"
              actions={
                <>
                  <PasteButton onPaste={setText} />
                  <button type="button" className={btnSm} onClick={() => setText("")} disabled={!text}>
                    Clear
                  </button>
                </>
              }
            >
              <textarea
                id={`${baseId}-text`}
                aria-label="URL or text to encode"
                value={text}
                onChange={(e) => setText(e.target.value)}
                spellCheck={false}
                placeholder="https://example.com or any text…"
                className={`w-full h-44 rounded-xl bg-[var(--color-surface)] border border-[var(--color-border)] p-3 font-mono text-sm leading-6 focus:outline-none focus:border-zinc-500 placeholder:text-zinc-600 ${FOCUS_RING}`}
              />
            </Panel>
          )}

          {mode === "wifi" && (
            <Panel label="Wi-Fi network" meta="stays in your browser — never in URL or sent anywhere">
              <div className="rounded-xl bg-[var(--color-surface)] border border-[var(--color-border)] p-4 space-y-4">
                <Field id={`${baseId}-ssid`} label="Network name (SSID)" required>
                  <input
                    id={`${baseId}-ssid`}
                    type="text"
                    value={ssid}
                    onChange={(e) => setSsid(e.target.value)}
                    placeholder="MyHomeWiFi"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className={inputCls}
                  />
                </Field>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <Segmented
                    label="Security"
                    size="sm"
                    options={[
                      { value: "WPA", label: "WPA / WPA2 / WPA3" },
                      { value: "WEP", label: "WEP" },
                      { value: "nopass", label: "Open" },
                    ]}
                    value={wifiSec}
                    onChange={setWifiSec}
                  />
                  <Toggle checked={wifiHidden} onChange={setWifiHidden}>
                    Hidden network
                  </Toggle>
                </div>

                {wifiSec !== "nopass" && (
                  <Field id={`${baseId}-wpass`} label="Password" required>
                    <div className="flex gap-2">
                      <input
                        id={`${baseId}-wpass`}
                        type={showWifiPass ? "text" : "password"}
                        value={wifiPass}
                        onChange={(e) => setWifiPass(e.target.value)}
                        placeholder="Wi-Fi password"
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        className={inputCls}
                      />
                      <button
                        type="button"
                        aria-pressed={showWifiPass}
                        onClick={() => setShowWifiPass((s) => !s)}
                        className={`${btn} shrink-0 ${FOCUS_RING}`}
                      >
                        {showWifiPass ? "Hide" : "Show"}
                      </button>
                    </div>
                  </Field>
                )}
              </div>
            </Panel>
          )}

          {mode === "vcard" && (
            <Panel label="Contact card" meta="vCard 3.0">
              <div className="rounded-xl bg-[var(--color-surface)] border border-[var(--color-border)] p-4 grid sm:grid-cols-2 gap-3.5">
                <div className="sm:col-span-2">
                  <Field id={`${baseId}-vcname`} label="Full name">
                    <input
                      id={`${baseId}-vcname`}
                      type="text"
                      value={vcName}
                      onChange={(e) => setVcName(e.target.value)}
                      placeholder="Alex P. Holder"
                      autoComplete="name"
                      className={inputCls}
                    />
                  </Field>
                </div>
                <Field id={`${baseId}-vcphone`} label="Phone">
                  <input
                    id={`${baseId}-vcphone`}
                    type="tel"
                    value={vcPhone}
                    onChange={(e) => setVcPhone(e.target.value)}
                    placeholder="+353 1 555 0199"
                    autoComplete="tel"
                    className={inputCls}
                  />
                </Field>
                <Field id={`${baseId}-vcemail`} label="Email">
                  <input
                    id={`${baseId}-vcemail`}
                    type="email"
                    value={vcEmail}
                    onChange={(e) => setVcEmail(e.target.value)}
                    placeholder="alex@definitely-real.example"
                    autoComplete="email"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className={inputCls}
                  />
                </Field>
                <Field id={`${baseId}-vcorg`} label="Organization">
                  <input
                    id={`${baseId}-vcorg`}
                    type="text"
                    value={vcOrg}
                    onChange={(e) => setVcOrg(e.target.value)}
                    placeholder="Department of Vague Affairs"
                    autoComplete="organization"
                    className={inputCls}
                  />
                </Field>
                <Field id={`${baseId}-vcurl`} label="Website">
                  <input
                    id={`${baseId}-vcurl`}
                    type="url"
                    value={vcUrl}
                    onChange={(e) => setVcUrl(e.target.value)}
                    placeholder="https://definitely-real.example"
                    autoComplete="url"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className={inputCls}
                  />
                </Field>
              </div>
            </Panel>
          )}

          {mode === "sepa" && (
            <Panel label="SEPA transfer (EPC069-12)" meta="European banking apps · stays local">
              <div className="rounded-xl bg-[var(--color-surface)] border border-[var(--color-border)] p-4 grid sm:grid-cols-2 gap-3.5">
                <div className="sm:col-span-2">
                  <Field id={`${baseId}-sname`} label="Recipient name" required error={sepaNameErr}>
                    <input
                      id={`${baseId}-sname`}
                      type="text"
                      maxLength={70}
                      value={sepaName}
                      onChange={(e) => setSepaName(e.target.value)}
                      onBlur={() => touch("sepaName")}
                      aria-invalid={!!sepaNameErr}
                      aria-describedby={sepaNameErr ? `${baseId}-sname-err` : undefined}
                      placeholder="Veyth Hosting"
                      className={inputCls}
                    />
                  </Field>
                </div>

                <div className="sm:col-span-2">
                  <Field
                    id={`${baseId}-iban`}
                    label="IBAN"
                    required
                    error={sepaIbanErr}
                    hint="Mod-97 checksum verified locally."
                  >
                    <input
                      id={`${baseId}-iban`}
                      type="text"
                      value={sepaIban}
                      onChange={(e) => setSepaIban(e.target.value)}
                      onBlur={() => touch("iban")}
                      aria-invalid={!!sepaIbanErr}
                      aria-describedby={sepaIbanErr ? `${baseId}-iban-err` : `${baseId}-iban-hint`}
                      placeholder="DE89 3704 0044 0532 0130 00"
                      autoCorrect="off"
                      autoCapitalize="characters"
                      spellCheck={false}
                      className={inputCls}
                    />
                  </Field>
                </div>

                <Field id={`${baseId}-bic`} label="BIC (optional)" error={sepaBicErr}>
                  <input
                    id={`${baseId}-bic`}
                    type="text"
                    maxLength={11}
                    value={sepaBic}
                    onChange={(e) => setSepaBic(e.target.value)}
                    onBlur={() => touch("bic")}
                    aria-invalid={!!sepaBicErr}
                    aria-describedby={sepaBicErr ? `${baseId}-bic-err` : undefined}
                    placeholder="COBADEFFXXX"
                    autoCorrect="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    className={inputCls}
                  />
                </Field>

                <Field id={`${baseId}-amt`} label="Amount in EUR (optional)" error={sepaAmountErr}>
                  <input
                    id={`${baseId}-amt`}
                    type="text"
                    inputMode="decimal"
                    value={sepaAmount}
                    onChange={(e) => setSepaAmount(e.target.value)}
                    onBlur={() => touch("amount")}
                    aria-invalid={!!sepaAmountErr}
                    aria-describedby={sepaAmountErr ? `${baseId}-amt-err` : undefined}
                    placeholder="8.00"
                    className={inputCls}
                  />
                </Field>

                <div className="sm:col-span-2">
                  <Field id={`${baseId}-ref`} label="Reference / Note (optional)">
                    <input
                      id={`${baseId}-ref`}
                      type="text"
                      maxLength={140}
                      value={sepaRef}
                      onChange={(e) => setSepaRef(e.target.value)}
                      placeholder="Invoice #2026-04"
                      className={inputCls}
                    />
                  </Field>
                </div>
              </div>
            </Panel>
          )}

          {/* Colors & sizing */}
          <Panel
            label="Style & Export"
            actions={
              <div className="flex flex-wrap gap-1.5">
                {PRESETS.map((p) => (
                  <button
                    key={p.name}
                    type="button"
                    onClick={() => {
                      setFgParam(p.fg);
                      setBgParam(p.bg);
                    }}
                    className={`${btnSm} flex items-center gap-1.5 ${FOCUS_RING}`}
                  >
                    <span
                      className="inline-block w-2.5 h-2.5 rounded-full border border-zinc-600"
                      style={{ background: p.bg === "#ffffff" ? p.fg : p.bg }}
                      aria-hidden="true"
                    />
                    {p.name}
                  </button>
                ))}
              </div>
            }
          >
            <div className="rounded-xl bg-[var(--color-surface)] border border-[var(--color-border)] p-4 flex flex-wrap gap-x-6 gap-y-3 items-center">
              <label className="flex items-center gap-2 text-xs font-mono text-[var(--color-muted)] cursor-pointer">
                <span>DARK</span>
                <input
                  type="color"
                  aria-label="Foreground color"
                  value={fg}
                  onChange={(e) => setFgParam(e.target.value)}
                  className="h-7 w-9 rounded border border-[var(--color-border)] bg-transparent cursor-pointer"
                />
                <span className="text-zinc-400">{fg}</span>
              </label>

              <label className="flex items-center gap-2 text-xs font-mono text-[var(--color-muted)] cursor-pointer">
                <span>LIGHT</span>
                <input
                  type="color"
                  aria-label="Background color"
                  value={bg}
                  onChange={(e) => setBgParam(e.target.value)}
                  className="h-7 w-9 rounded border border-[var(--color-border)] bg-transparent cursor-pointer"
                />
                <span className="text-zinc-400">{bg}</span>
              </label>

              <Segmented
                label="Quiet zone"
                size="sm"
                options={[
                  { value: "2", label: "Compact (2)" },
                  { value: "4", label: "Standard (4)" },
                ]}
                value={quietParam}
                onChange={setQuietParam}
              />

              <Segmented
                label="PNG"
                size="sm"
                options={[
                  { value: "512", label: "512px" },
                  { value: "1024", label: "1024px" },
                  { value: "2048", label: "2048px" },
                ]}
                value={pngSize}
                onChange={setPngSize}
              />
            </div>
          </Panel>

          {built.payload && (
            <details className="rounded-xl bg-[var(--color-surface)] border border-[var(--color-border)] px-3.5 py-2.5 text-sm">
              <summary className="cursor-pointer select-none text-xs font-mono text-[var(--color-muted)] uppercase tracking-wide hover:text-white">
                Inspect encoded payload (verify zero tracking redirects)
              </summary>
              <div className="mt-2.5 space-y-2">
                <pre className="rounded-lg bg-[var(--color-bg)] border border-[var(--color-border)] p-2.5 font-mono text-xs overflow-auto whitespace-pre-wrap break-all text-zinc-300">
                  {built.payload}
                </pre>
                <div className="flex justify-end">
                  <CopyButton text={built.payload} label="Copy payload" small />
                </div>
              </div>
            </details>
          )}
        </div>

        {/* Right: Crisp SVG preview + downloads */}
        <Panel
          label="Preview"
          meta={encoded.ok ? `${encoded.size}×${encoded.size}` : "waiting for input"}
          actions={
            <>
              <button
                type="button"
                onClick={handleCopyPng}
                disabled={!encoded.ok}
                className={`${btnSm} ${FOCUS_RING}`}
              >
                {pngFlash || "Copy PNG"}
              </button>
              <CopyButton text={svgMarkup} label="Copy SVG" small disabled={!encoded.ok} />
            </>
          }
        >
          <div className="rounded-2xl bg-[var(--color-surface)] border border-[var(--color-border)] p-5 flex flex-col items-center gap-4">
            <div className="w-full max-w-[300px] aspect-square rounded-xl overflow-hidden border border-[var(--color-border)] flex items-center justify-center bg-[var(--color-bg)]">
              {encoded.ok ? (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox={`0 0 ${encoded.size} ${encoded.size}`}
                  shapeRendering="crispEdges"
                  role="img"
                  aria-label={`QR code for ${mode} payload`}
                  className="w-full h-full block"
                >
                  <rect width="100%" height="100%" fill={bg} />
                  <path d={encoded.pathD} fill={fg} />
                </svg>
              ) : (
                <p className="px-6 text-center text-sm text-zinc-500">
                  {built.issue || "QR preview appears here."}
                </p>
              )}
            </div>

            <div className="flex flex-wrap justify-center gap-2 w-full">
              <button
                type="button"
                onClick={handleDownloadPng}
                disabled={!encoded.ok}
                className={`px-4 py-2 rounded-full bg-[var(--color-accent)] text-black font-medium text-sm hover:brightness-95 disabled:opacity-40 disabled:pointer-events-none transition ${FOCUS_RING}`}
              >
                Download PNG ({pngSize}px)
              </button>
              <button
                type="button"
                onClick={handleDownloadSvg}
                disabled={!encoded.ok}
                className={`${btn} ${FOCUS_RING}`}
              >
                Download SVG
              </button>
            </div>

            {exportErr && (
              <p className="text-xs text-red-300" role="alert">
                {exportErr}
              </p>
            )}

            <p className="text-xs text-zinc-500 text-center">
              Direct static encoding — no redirect links, no expiry, no scans tracked.
            </p>
          </div>
        </Panel>
      </div>
    </div>
  );
}

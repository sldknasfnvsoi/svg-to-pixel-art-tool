import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Upload, Download, Copy, RotateCcw, Grid3x3, AlignCenter } from "lucide-react";

type SymMode = "none" | "vertical" | "horizontal" | "both";

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <text x="50" y="82" text-anchor="middle" font-family="Georgia, serif" font-size="96" font-weight="700" fill="black">A</text>
</svg>`;

// Render an SVG string to an ImageData at given canvas size.
async function rasterizeSVG(svg: string, size: number): Promise<ImageData> {
  const blob = new Blob([svg], { type: "image/svg+xml" });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error("Failed to load SVG"));
      i.src = url;
    });
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const ctx = c.getContext("2d")!;
    ctx.clearRect(0, 0, size, size);
    // Fit-contain into square.
    const iw = img.naturalWidth || img.width || size;
    const ih = img.naturalHeight || img.height || size;
    const scale = Math.min(size / iw, size / ih);
    const w = iw * scale;
    const h = ih * scale;
    ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
    return ctx.getImageData(0, 0, size, size);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Find tight alpha bbox.
function alphaBBox(img: ImageData, alphaCut = 8) {
  const { width: W, height: H, data } = img;
  let minX = W, minY = H, maxX = -1, maxY = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const a = data[(y * W + x) * 4 + 3];
      if (a > alphaCut) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { x: 0, y: 0, w: W, h: H };
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

// Average alpha (0..1) per cell in an N×N grid covering the bbox.
function sampleGrid(img: ImageData, N: number, square: boolean) {
  const { width: W, data } = img;
  let bb = alphaBBox(img);
  // Optionally expand to a centered square so the cell aspect is uniform
  // and the natural geometry of the glyph is preserved.
  if (square) {
    const cx = bb.x + bb.w / 2;
    const cy = bb.y + bb.h / 2;
    const side = Math.max(bb.w, bb.h);
    bb = { x: cx - side / 2, y: cy - side / 2, w: side, h: side };
  }
  const cellW = bb.w / N;
  const cellH = bb.h / N;
  const grid = new Float32Array(N * N);
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      const x0 = Math.max(0, Math.floor(bb.x + c * cellW));
      const y0 = Math.max(0, Math.floor(bb.y + r * cellH));
      const x1 = Math.min(img.width, Math.ceil(bb.x + (c + 1) * cellW));
      const y1 = Math.min(img.height, Math.ceil(bb.y + (r + 1) * cellH));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          sum += data[(y * W + x) * 4 + 3];
          count++;
        }
      }
      grid[r * N + c] = count > 0 ? sum / count / 255 : 0;
    }
  }
  return grid;
}

// Enforce perfect symmetry on the grid by taking the max coverage across
// mirror partners — this guarantees that a vertically-symmetric source like
// "A" produces a perfectly symmetric pixel result, while preserving thin
// strokes that could otherwise be lost to averaging.
function symmetrize(grid: Float32Array, N: number, mode: SymMode) {
  if (mode === "none") return grid;
  const out = new Float32Array(N * N);
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      const partners: number[] = [grid[r * N + c]];
      if (mode === "vertical" || mode === "both") partners.push(grid[r * N + (N - 1 - c)]);
      if (mode === "horizontal" || mode === "both") partners.push(grid[(N - 1 - r) * N + c]);
      if (mode === "both") partners.push(grid[(N - 1 - r) * N + (N - 1 - c)]);
      out[r * N + c] = Math.max(...partners);
    }
  }
  return out;
}

function binarize(grid: Float32Array, threshold: number) {
  const out = new Uint8Array(grid.length);
  for (let i = 0; i < grid.length; i++) out[i] = grid[i] >= threshold ? 1 : 0;
  return out;
}

function gridToSVG(bits: Uint8Array, N: number, fg: string, bg: string, cell = 16) {
  const size = N * cell;
  let rects = "";
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      if (bits[r * N + c]) {
        rects += `<rect x="${c * cell}" y="${r * cell}" width="${cell}" height="${cell}"/>`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="${bg}"/><g fill="${fg}">${rects}</g></svg>`;
}

export default function App() {
  const [svgText, setSvgText] = useState<string>(SAMPLE_SVG);
  const [filename, setFilename] = useState<string>("sample-A.svg");
  const [resolution, setResolution] = useState(24);
  const [threshold, setThreshold] = useState(0.45);
  const [sym, setSym] = useState<SymMode>("vertical");
  const [squareBox, setSquareBox] = useState(true);
  const [showGrid, setShowGrid] = useState(true);
  const [fg, setFg] = useState("#15140f");
  const [bg, setBg] = useState("#d3ff2c");
  const [imgData, setImgData] = useState<ImageData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);

  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const originalRef = useRef<HTMLDivElement>(null);

  // Rasterize whenever SVG changes.
  useEffect(() => {
    let alive = true;
    setErr(null);
    rasterizeSVG(svgText, 1024)
      .then((d) => alive && setImgData(d))
      .catch((e) => alive && setErr(e.message));
    return () => {
      alive = false;
    };
  }, [svgText]);

  // Render original preview.
  useEffect(() => {
    if (!originalRef.current) return;
    originalRef.current.innerHTML = svgText;
    const el = originalRef.current.querySelector("svg");
    if (el) {
      el.setAttribute("width", "100%");
      el.setAttribute("height", "100%");
      el.style.maxWidth = "100%";
      el.style.maxHeight = "100%";
    }
  }, [svgText]);

  const { bits, grid } = useMemo(() => {
    if (!imgData) return { bits: new Uint8Array(0), grid: new Float32Array(0) };
    const g = sampleGrid(imgData, resolution, squareBox);
    const s = symmetrize(g, resolution, sym);
    return { bits: binarize(s, threshold), grid: s };
  }, [imgData, resolution, threshold, sym, squareBox]);

  // Render pixel canvas.
  useEffect(() => {
    const cvs = previewCanvasRef.current;
    if (!cvs || bits.length === 0) return;
    const N = resolution;
    const cell = Math.floor(560 / N);
    const px = cell * N;
    cvs.width = px;
    cvs.height = px;
    cvs.style.width = `${px}px`;
    cvs.style.height = `${px}px`;
    const ctx = cvs.getContext("2d")!;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = fg;
    for (let r = 0; r < N; r++) {
      for (let c = 0; c < N; c++) {
        if (bits[r * N + c]) ctx.fillRect(c * cell, r * cell, cell, cell);
      }
    }
    if (showGrid) {
      ctx.strokeStyle = "rgba(21,20,15,0.12)";
      ctx.lineWidth = 1;
      for (let i = 0; i <= N; i++) {
        ctx.beginPath();
        ctx.moveTo(i * cell + 0.5, 0);
        ctx.lineTo(i * cell + 0.5, px);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, i * cell + 0.5);
        ctx.lineTo(px, i * cell + 0.5);
        ctx.stroke();
      }
    }
  }, [bits, resolution, fg, bg, showGrid]);

  const onFile = useCallback(async (file: File) => {
    if (!file) return;
    const text = await file.text();
    if (!text.includes("<svg")) {
      setErr("File doesn't look like SVG.");
      return;
    }
    setFilename(file.name);
    setSvgText(text);
  }, []);

  const downloadPNG = () => {
    const cvs = previewCanvasRef.current;
    if (!cvs) return;
    const off = document.createElement("canvas");
    const N = resolution;
    const cell = 32;
    off.width = N * cell;
    off.height = N * cell;
    const ctx = off.getContext("2d")!;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, off.width, off.height);
    ctx.fillStyle = fg;
    for (let r = 0; r < N; r++) {
      for (let c = 0; c < N; c++) {
        if (bits[r * N + c]) ctx.fillRect(c * cell, r * cell, cell, cell);
      }
    }
    off.toBlob((b) => {
      if (!b) return;
      const url = URL.createObjectURL(b);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename.replace(/\.svg$/i, "") + `-${N}px.png`;
      a.click();
      URL.revokeObjectURL(url);
    });
  };

  const downloadSVG = () => {
    const out = gridToSVG(bits, resolution, fg, bg);
    const blob = new Blob([out], { type: "image/svg+xml" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename.replace(/\.svg$/i, "") + `-${resolution}px.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const copySVG = async () => {
    const out = gridToSVG(bits, resolution, fg, bg);
    await navigator.clipboard.writeText(out);
  };

  const filledCount = useMemo(() => {
    let n = 0;
    for (let i = 0; i < bits.length; i++) if (bits[i]) n++;
    return n;
  }, [bits]);

  return (
    <div
      className="size-full min-h-screen bg-background text-foreground"
      style={{
        fontFamily: "Inter, system-ui, sans-serif",
        backgroundImage:
          "radial-gradient(rgba(21,20,15,0.06) 1px, transparent 1px)",
        backgroundSize: "14px 14px",
      }}
    >
      {/* Header */}
      <header className="border-b border-border">
        <div className="px-6 py-4 flex items-baseline justify-between gap-6">
          <div
            className="text-xs tracking-[0.18em] uppercase text-muted-foreground"
            style={{ fontFamily: "JetBrains Mono, monospace" }}
          >
            svg → pixel grid · symmetry-locked
          </div>
          <div
            className="text-xs text-muted-foreground"
            style={{ fontFamily: "JetBrains Mono, monospace" }}
          >
            {resolution}×{resolution} · {filledCount} cells lit
          </div>
        </div>
      </header>

      <main className="grid grid-cols-1 lg:grid-cols-[340px_1fr] min-h-[calc(100vh-65px)]">
        {/* Controls */}
        <aside className="border-r border-border p-5 space-y-6 bg-card/40">
          {/* Drop zone */}
          <label
            onDragOver={(e) => {
              e.preventDefault();
              setDrag(true);
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              const f = e.dataTransfer.files?.[0];
              if (f) onFile(f);
            }}
            className={`block border-2 border-dashed rounded-sm p-5 cursor-pointer transition-colors ${
              drag ? "border-foreground bg-accent/40" : "border-border hover:border-foreground/50"
            }`}
          >
            <input
              type="file"
              accept=".svg,image/svg+xml"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onFile(f);
              }}
            />
            <div className="flex items-start gap-3">
              <Upload size={18} className="mt-0.5" />
              <div className="space-y-1">
                <div className="text-sm">Drop SVG · or click</div>
                <div
                  className="text-xs text-muted-foreground truncate max-w-[220px]"
                  style={{ fontFamily: "JetBrains Mono, monospace" }}
                >
                  {filename}
                </div>
              </div>
            </div>
          </label>

          {/* Paste */}
          <div className="space-y-2">
            <Label>Paste SVG markup</Label>
            <textarea
              value={svgText}
              onChange={(e) => setSvgText(e.target.value)}
              spellCheck={false}
              className="w-full h-28 rounded-sm border border-border bg-input-background p-2 text-xs resize-none focus:outline-none focus:ring-1 focus:ring-ring"
              style={{ fontFamily: "JetBrains Mono, monospace" }}
            />
            {err && (
              <div className="text-xs text-destructive" style={{ fontFamily: "JetBrains Mono, monospace" }}>
                {err}
              </div>
            )}
          </div>

          {/* Resolution */}
          <div className="space-y-2">
            <div className="flex items-baseline justify-between">
              <Label>Resolution</Label>
              <Mono>
                {resolution}×{resolution}
              </Mono>
            </div>
            <input
              type="range"
              min={6}
              max={96}
              step={1}
              value={resolution}
              onChange={(e) => setResolution(parseInt(e.target.value))}
              className="w-full accent-foreground"
            />
            <div className="flex flex-wrap gap-1">
              {[8, 12, 16, 24, 32, 48, 64].map((n) => (
                <Chip key={n} active={resolution === n} onClick={() => setResolution(n)}>
                  {n}
                </Chip>
              ))}
            </div>
          </div>

          {/* Threshold */}
          <div className="space-y-2">
            <div className="flex items-baseline justify-between">
              <Label>Coverage threshold</Label>
              <Mono>{(threshold * 100).toFixed(0)}%</Mono>
            </div>
            <input
              type="range"
              min={0.05}
              max={0.95}
              step={0.01}
              value={threshold}
              onChange={(e) => setThreshold(parseFloat(e.target.value))}
              className="w-full accent-foreground"
            />
            <div className="text-xs text-muted-foreground leading-snug">
              How filled a cell must be to count as a pixel. Lower keeps thin
              strokes (the leg of an <em>R</em>); higher cleans noise.
            </div>
          </div>

          {/* Symmetry */}
          <div className="space-y-2">
            <Label>Symmetry lock</Label>
            <div className="grid grid-cols-4 gap-1">
              {(["none", "vertical", "horizontal", "both"] as SymMode[]).map((m) => (
                <button
                  key={m}
                  onClick={() => setSym(m)}
                  className={`text-xs py-2 rounded-sm border transition-colors ${
                    sym === m
                      ? "bg-foreground text-primary-foreground border-foreground"
                      : "border-border hover:border-foreground/50"
                  }`}
                  style={{ fontFamily: "JetBrains Mono, monospace" }}
                >
                  {m === "none" ? "off" : m === "vertical" ? "│" : m === "horizontal" ? "─" : "┼"}
                </button>
              ))}
            </div>
            <div className="text-xs text-muted-foreground leading-snug">
              Locks mirror cells to identical state by max-coverage merge.
              Use vertical for letters like A, M, T. Off for asymmetric forms
              like R, G, S.
            </div>
          </div>

          {/* Box mode */}
          <div className="space-y-2">
            <Label>Sampling box</Label>
            <div className="grid grid-cols-2 gap-1">
              <button
                onClick={() => setSquareBox(true)}
                className={`text-xs py-2 rounded-sm border flex items-center justify-center gap-1.5 transition-colors ${
                  squareBox ? "bg-foreground text-primary-foreground border-foreground" : "border-border hover:border-foreground/50"
                }`}
              >
                <AlignCenter size={12} /> centered square
              </button>
              <button
                onClick={() => setSquareBox(false)}
                className={`text-xs py-2 rounded-sm border flex items-center justify-center gap-1.5 transition-colors ${
                  !squareBox ? "bg-foreground text-primary-foreground border-foreground" : "border-border hover:border-foreground/50"
                }`}
              >
                <Grid3x3 size={12} /> tight bbox
              </button>
            </div>
          </div>

          {/* Colors */}
          <div className="grid grid-cols-2 gap-3">
            <Swatch label="Pixel" value={fg} onChange={setFg} />
            <Swatch label="Ground" value={bg} onChange={setBg} />
          </div>

          {/* Grid toggle */}
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={showGrid}
              onChange={(e) => setShowGrid(e.target.checked)}
              className="accent-foreground"
            />
            Show grid overlay
          </label>

          <button
            onClick={() => {
              setSvgText(SAMPLE_SVG);
              setFilename("sample-A.svg");
              setResolution(24);
              setThreshold(0.45);
              setSym("vertical");
            }}
            className="w-full text-xs py-2 border border-border rounded-sm hover:border-foreground/50 flex items-center justify-center gap-2"
            style={{ fontFamily: "JetBrains Mono, monospace" }}
          >
            <RotateCcw size={12} /> reset
          </button>
        </aside>

        {/* Workspace */}
        <section className="p-6 lg:p-10 space-y-8 overflow-auto">
          <div className="grid grid-cols-1 xl:grid-cols-[1fr_280px] gap-8 items-start">
            {/* Pixel result */}
            <div className="space-y-4">
              <div className="flex items-baseline gap-3">
                <h2 style={{ fontFamily: "Fraunces, serif", fontWeight: 500 }}>
                  Pixel output
                </h2>
                <div className="h-px flex-1 bg-border" />
                <Mono>cell = {Math.floor(560 / resolution)}px</Mono>
              </div>
              <div className="inline-block p-4 bg-card border border-border rounded-sm shadow-[0_1px_0_rgba(0,0,0,0.04),0_24px_60px_-20px_rgba(0,0,0,0.18)]">
                <canvas ref={previewCanvasRef} className="block" style={{ imageRendering: "pixelated" }} />
              </div>

              <div className="flex flex-wrap gap-2 pt-2">
                <Action onClick={downloadPNG} icon={<Download size={14} />}>
                  Download PNG
                </Action>
                <Action onClick={downloadSVG} icon={<Download size={14} />}>
                  Download SVG
                </Action>
                <Action onClick={copySVG} icon={<Copy size={14} />} ghost>
                  Copy SVG markup
                </Action>
              </div>
            </div>

            {/* Side: original + tiny chip */}
            <div className="space-y-6 sticky top-6">
              <div className="space-y-3">
                <div className="flex items-baseline gap-3">
                  <Label>Source</Label>
                  <div className="h-px flex-1 bg-border" />
                </div>
                <div
                  ref={originalRef}
                  className="aspect-square w-full bg-card border border-border rounded-sm p-6 flex items-center justify-center"
                />
              </div>

              <div className="space-y-3">
                <div className="flex items-baseline gap-3">
                  <Label>1:1 preview</Label>
                  <div className="h-px flex-1 bg-border" />
                </div>
                <ChipCanvas bits={bits} N={resolution} fg={fg} bg={bg} cell={4} />
              </div>

              <div
                className="text-xs leading-relaxed text-muted-foreground border-l-2 pl-3"
                style={{ borderColor: "var(--accent)" }}
              >
                Pixels are sampled from a centered square covering the SVG's
                alpha bounding box, so every cell renders at exactly the same
                size. Symmetry lock then mirrors cells across the chosen axis
                — a perfectly symmetric source like <em>A</em> produces a
                perfectly symmetric grid.
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="text-xs tracking-[0.16em] uppercase text-muted-foreground"
      style={{ fontFamily: "JetBrains Mono, monospace" }}
    >
      {children}
    </div>
  );
}

function Mono({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-xs text-muted-foreground" style={{ fontFamily: "JetBrains Mono, monospace" }}>
      {children}
    </span>
  );
}

function Chip({
  active,
  onClick,
  children,
}: {
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`px-2 py-1 text-xs rounded-sm border transition-colors ${
        active
          ? "bg-foreground text-primary-foreground border-foreground"
          : "border-border hover:border-foreground/50"
      }`}
      style={{ fontFamily: "JetBrains Mono, monospace" }}
    >
      {children}
    </button>
  );
}

function Swatch({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <label className="block space-y-1.5">
      <Label>{label}</Label>
      <div className="flex items-center gap-2 border border-border rounded-sm pl-2 pr-1 py-1">
        <input
          type="color"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-7 h-7 rounded-sm cursor-pointer bg-transparent border-0 p-0"
        />
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-full bg-transparent text-xs focus:outline-none"
          style={{ fontFamily: "JetBrains Mono, monospace" }}
        />
      </div>
    </label>
  );
}

function Action({
  children,
  onClick,
  icon,
  ghost,
}: {
  children: React.ReactNode;
  onClick: () => void;
  icon?: React.ReactNode;
  ghost?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={`inline-flex items-center gap-2 px-3 py-2 text-sm rounded-sm border transition-colors ${
        ghost
          ? "border-border hover:border-foreground/50 bg-transparent"
          : "bg-foreground text-primary-foreground border-foreground hover:opacity-90"
      }`}
    >
      {icon}
      {children}
    </button>
  );
}

function ChipCanvas({
  bits,
  N,
  fg,
  bg,
  cell,
}: {
  bits: Uint8Array;
  N: number;
  fg: string;
  bg: string;
  cell: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || bits.length === 0) return;
    const px = N * cell;
    c.width = px;
    c.height = px;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = fg;
    for (let r = 0; r < N; r++) {
      for (let col = 0; col < N; col++) {
        if (bits[r * N + col]) ctx.fillRect(col * cell, r * cell, cell, cell);
      }
    }
  }, [bits, N, fg, bg, cell]);
  return (
    <div className="bg-card border border-border rounded-sm p-3 inline-block">
      <canvas ref={ref} style={{ imageRendering: "pixelated", display: "block" }} />
    </div>
  );
}

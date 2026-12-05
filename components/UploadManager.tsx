'use client';
import { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';

// ── Upload items ────────────────────────────────────────────────────────────
interface UploadItem {
  kind: 'upload';
  id: string;
  name: string;
  progress: number; // 0-100
  status: 'pending' | 'uploading' | 'done' | 'error';
  error?: string;
  note?: string; // e.g. "retrying (2/8)" while a piece is being sent again
}

// ── Pieces ──────────────────────────────────────────────────────────────────
// 25 MB keeps each request well under Cloudflare's 100 MB cap and quick enough to beat its timeout.
const CHUNK_SIZE = 25 * 1024 * 1024;
const MAX_FAILURES = 8; // in a row, for one piece; backs off 1s, 2s, 4s ... up to 30s between tries

interface PieceResult { status: number; body: { received?: number; done?: boolean; error?: string } }

/** A random id for one upload. Works on plain-http LAN addresses, where crypto.randomUUID doesn't exist. */
function newUploadId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Sends one piece. XHR rather than fetch, because only XHR reports upload progress. */
function sendPiece(url: string, piece: Blob, onProgress: (loaded: number) => void): Promise<PieceResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.upload.addEventListener('progress', e => onProgress(e.loaded));
    xhr.addEventListener('load', () => {
      let body: PieceResult['body'] = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* a proxy's HTML error page */ }
      resolve({ status: xhr.status, body });
    });
    xhr.addEventListener('error', () => reject(new Error('Network error')));
    xhr.addEventListener('abort', () => reject(new Error('Cancelled')));
    xhr.open('POST', url);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.send(piece);
  });
}

// ── Operation items (copy / move) ───────────────────────────────────────────
interface OperationItem {
  kind: 'operation';
  id: string;
  jobId: string;
  name: string;
  type: 'copy' | 'move';
  status: 'running' | 'done' | 'error';
  error?: string;
}

type QueueItem = UploadItem | OperationItem;

// ── Context ─────────────────────────────────────────────────────────────────
type ChangeListener = (folders: string[]) => void;

interface UploadContextValue {
  addFiles: (files: File[], folder: string) => void;
  /** `folders`: every folder the job touches, so whichever one is on screen reloads when it ends. */
  addOperation: (jobId: string, name: string, type: 'copy' | 'move', folders: string[]) => void;
  /** Tell any open folder view that these folders' contents changed. */
  notifyChanged: (folders: string[]) => void;
  subscribe: (fn: ChangeListener) => () => void;
}

const UploadContext = createContext<UploadContextValue>({
  addFiles: () => {},
  addOperation: () => {},
  notifyChanged: () => {},
  subscribe: () => () => {},
});

export function useUpload() {
  return useContext(UploadContext);
}

/** Calls `fn` with the changed folders whenever an upload, move, copy or delete finishes anywhere in the app. */
export function useFilesChanged(fn: ChangeListener) {
  const { subscribe } = useContext(UploadContext);
  const ref = useRef(fn);
  useEffect(() => { ref.current = fn; });
  useEffect(() => subscribe(folders => ref.current(folders)), [subscribe]);
}

/** The folder a path lives in ("" for the top level). */
export const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

// ── Provider ─────────────────────────────────────────────────────────────────
export function UploadProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [minimized, setMinimized] = useState(false);
  const queueRef = useRef<{ file: File; folder: string; id: string }[]>([]);
  const activeRef = useRef(0);
  const MAX_CONCURRENT = 3;
  const listenersRef = useRef(new Set<ChangeListener>());

  const notifyChanged = useCallback((folders: string[]) => {
    for (const fn of listenersRef.current) fn(folders);
  }, []);
  const subscribe = useCallback((fn: ChangeListener) => {
    listenersRef.current.add(fn);
    return () => { listenersRef.current.delete(fn); };
  }, []);

  // ── Helpers ─────────────────────────────────────────────────────────────
  function updateItem(id: string, patch: Partial<QueueItem>) {
    setItems(prev => prev.map(u => u.id === id ? { ...u, ...patch } as QueueItem : u));
  }

  // ── Upload logic ─────────────────────────────────────────────────────────
  const processQueue = useCallback(() => {
    while (activeRef.current < MAX_CONCURRENT && queueRef.current.length > 0) {
      const item = queueRef.current.shift()!;
      activeRef.current++;
      uploadFile(item.file, item.folder, item.id);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Every file goes up in pieces, so no single request is over Cloudflare's 100 MB limit (or near
  // its 100-second timeout on a slow connection). Pieces that fail are sent again; the server says
  // how much it already has, so a dropped connection only costs the piece that was in flight.
  async function uploadFile(file: File, folder: string, id: string) {
    const uploadId = newUploadId();
    const base = `/api/files/upload-chunk?id=${uploadId}&total=${file.size}` +
      `&name=${encodeURIComponent(file.name)}&folder=${encodeURIComponent(folder)}`;
    let offset = 0;
    let failures = 0;

    updateItem(id, { status: 'uploading', progress: 0 } as Partial<UploadItem>);
    const showProgress = (sent: number) => updateItem(id, {
      progress: file.size === 0 ? 100 : Math.min(100, Math.floor((sent / file.size) * 100)),
    } as Partial<UploadItem>);

    try {
      for (;;) {
        const end = Math.min(offset + CHUNK_SIZE, file.size);
        let r: PieceResult;
        try {
          r = await sendPiece(`${base}&offset=${offset}`, file.slice(offset, end), (loaded) => showProgress(offset + loaded));
        } catch {
          r = { status: 0, body: {} };
        }

        if (r.status >= 200 && r.status < 300) {
          if (r.body.done) break;
          offset = Number(r.body.received ?? end);
          failures = 0;
          updateItem(id, { note: undefined } as Partial<UploadItem>);
          showProgress(offset);
          continue;
        }
        if (r.status === 409 && typeof r.body.received === 'number') {
          // The server has a different amount than we thought (a piece half-arrived): carry on from there.
          if (r.body.received <= offset) failures++;
          offset = r.body.received;
          if (failures > MAX_FAILURES) throw new Error('Upload keeps stalling');
          continue;
        }
        const retryable = r.status === 0 || r.status === 423 || r.status === 429 || r.status >= 500;
        if (!retryable || ++failures > MAX_FAILURES) {
          throw new Error(r.body.error || (r.status === 0 ? 'Network error' : `HTTP ${r.status}`));
        }
        updateItem(id, { note: `retrying (${failures}/${MAX_FAILURES})` } as Partial<UploadItem>);
        await sleep(Math.min(30_000, 1000 * 2 ** (failures - 1)));
      }
      updateItem(id, { status: 'done', progress: 100, note: undefined } as Partial<UploadItem>);
      notifyChanged([folder]);
    } catch (e) {
      updateItem(id, { status: 'error', note: undefined, error: e instanceof Error ? e.message : 'Upload failed' } as Partial<UploadItem>);
      // Don't leave the pieces sitting on the server.
      fetch(`/api/files/upload-chunk?id=${uploadId}`, { method: 'DELETE' }).catch(() => {});
    } finally {
      activeRef.current--;
      processQueue();
    }
  }

  const addFiles = useCallback((files: File[], folder: string) => {
    const newItems: UploadItem[] = files.map(f => ({
      kind: 'upload' as const,
      id: `${Date.now()}-${Math.random()}`,
      name: f.name,
      progress: 0,
      status: 'pending',
    }));

    setItems(prev => [...prev, ...newItems]);
    setMinimized(false);

    files.forEach((f, i) => {
      queueRef.current.push({ file: f, folder, id: newItems[i].id });
    });

    processQueue();
  }, [processQueue]);

  // ── Operation (copy/move) logic ──────────────────────────────────────────
  const addOperation = useCallback((
    jobId: string,
    name: string,
    type: 'copy' | 'move',
    folders: string[],
  ) => {
    const id = `op-${jobId}`;
    const opItem: OperationItem = {
      kind: 'operation',
      id,
      jobId,
      name,
      type,
      status: 'running',
    };

    setItems(prev => [...prev, opItem]);
    setMinimized(false);

    // Poll until the job finishes
    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/files/job-status?id=${jobId}`);
        if (!res.ok) {
          clearInterval(interval);
          updateItem(id, { status: 'error', error: `Server error ${res.status}` } as Partial<OperationItem>);
          notifyChanged(folders);
          return;
        }
        const job = await res.json();
        if (job.status === 'done') {
          clearInterval(interval);
          updateItem(id, { status: 'done' } as Partial<OperationItem>);
          notifyChanged(folders);
        } else if (job.status === 'error') {
          clearInterval(interval);
          updateItem(id, { status: 'error', error: job.error || 'Unknown error' } as Partial<OperationItem>);
          notifyChanged(folders); // a move that failed halfway still moved some things
        }
      } catch {
        clearInterval(interval);
        updateItem(id, { status: 'error', error: 'Network error' } as Partial<OperationItem>);
      }
    }, 600);
  }, [notifyChanged]);

  // ── Derived state ─────────────────────────────────────────────────────────
  const activeItems = items.filter(u =>
    u.kind === 'upload'
      ? (u.status === 'uploading' || u.status === 'pending')
      : u.status === 'running'
  );
  const doneItems = items.filter(u =>
    u.kind === 'upload' ? u.status === 'done' : u.status === 'done'
  );
  const hasError = items.some(u =>
    u.kind === 'upload' ? u.status === 'error' : u.status === 'error'
  );

  function dismiss() { setItems([]); }

  function headerLabel() {
    if (activeItems.length > 0) {
      const uploadCount = activeItems.filter(u => u.kind === 'upload').length;
      const opCount = activeItems.filter(u => u.kind === 'operation').length;
      const parts: string[] = [];
      if (uploadCount > 0) parts.push(`uploading ${uploadCount} file${uploadCount !== 1 ? 's' : ''}`);
      if (opCount > 0) parts.push(`${opCount} operation${opCount !== 1 ? 's' : ''} in progress`);
      return parts.join(', ');
    }
    if (hasError) return '⚠ Some operations failed';
    return `✓ ${doneItems.length} operation${doneItems.length !== 1 ? 's' : ''} complete`;
  }

  // ── Animated pulse bar for operations in progress ─────────────────────────
  const pulseStyle: React.CSSProperties = {
    background: 'linear-gradient(90deg, var(--primary) 0%, var(--accent-cyan) 50%, var(--primary) 100%)',
    backgroundSize: '200% 100%',
    animation: 'pulse-bar 1.6s ease-in-out infinite',
    width: '100%',
  };

  return (
    <UploadContext.Provider value={{ addFiles, addOperation, notifyChanged, subscribe }}>
      {children}
      {items.length > 0 && (
        <div className="upload-manager" style={{ bottom: activeItems.length > 0 ? 24 : 80 }}>
          <div className="upload-manager-header">
            <span style={{ textTransform: 'capitalize' }}>{headerLabel()}</span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                className="btn btn-ghost btn-sm btn-icon"
                style={{ width: 24, height: 24, padding: 0, fontSize: '0.75rem' }}
                onClick={() => setMinimized(!minimized)}
              >
                {minimized ? '▲' : '▼'}
              </button>
              <button
                className="btn btn-ghost btn-sm btn-icon"
                style={{ width: 24, height: 24, padding: 0, fontSize: '0.75rem' }}
                onClick={dismiss}
              >
                ✕
              </button>
            </div>
          </div>

          {!minimized && (
            <div style={{ maxHeight: 240, overflowY: 'auto' }}>
              {items.slice(-8).map(item => {
                if (item.kind === 'upload') {
                  return (
                    <div key={item.id} className="upload-item">
                      <div className="upload-item-name">{item.name}</div>
                      <div className="upload-progress-track">
                        <div
                          className="upload-progress-bar"
                          style={{
                            width: `${item.progress}%`,
                            background: item.status === 'error'
                              ? 'var(--danger)'
                              : item.status === 'done'
                              ? 'var(--success)'
                              : 'linear-gradient(90deg, var(--primary), var(--accent-cyan))',
                          }}
                        />
                      </div>
                      <div className="upload-status">
                        {item.status === 'pending' && 'Queued'}
                        {item.status === 'uploading' && `${item.progress}%${item.note ? ` · ${item.note}` : ''}`}
                        {item.status === 'done' && '✓ Done'}
                        {item.status === 'error' && `✗ ${item.error}`}
                      </div>
                    </div>
                  );
                } else {
                  // Operation item
                  const typeLabel = item.type === 'copy' ? 'Copy' : 'Move';
                  return (
                    <div key={item.id} className="upload-item">
                      <div className="upload-item-name">
                        <span style={{ color: 'var(--text-muted)', fontSize: '0.72rem', marginRight: 4 }}>
                          [{typeLabel}]
                        </span>
                        {item.name}
                      </div>
                      <div className="upload-progress-track">
                        <div
                          className="upload-progress-bar"
                          style={
                            item.status === 'running'
                              ? pulseStyle
                              : {
                                  width: '100%',
                                  background: item.status === 'error'
                                    ? 'var(--danger)'
                                    : 'var(--success)',
                                }
                          }
                        />
                      </div>
                      <div className="upload-status">
                        {item.status === 'running' && '…'}
                        {item.status === 'done' && '✓ Done'}
                        {item.status === 'error' && `✗ ${item.error}`}
                      </div>
                    </div>
                  );
                }
              })}
            </div>
          )}
        </div>
      )}
    </UploadContext.Provider>
  );
}

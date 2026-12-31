'use client';
import { useEffect, useState, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import FileItem from './FileItem';
import GalleryView from './GalleryView';
import Lightbox from './Lightbox';
import SelectionBar from './SelectionBar';
import DeleteModal from './DeleteModal';
import FolderTreePicker from './FolderTreePicker';
import { useUpload, useFilesChanged, parentOf } from './UploadManager';

interface FileEntry {
  name: string;
  isDir: boolean;
  type: string;
  size: number | null;
  sizeFormatted: string | null;
  modified: string;
  path: string;
}

interface Props {
  folder: string;
}

export default function FileBrowser({ folder }: Props) {
  const router = useRouter();
  const { addFiles, addOperation, notifyChanged } = useUpload();

  const [files, setFiles] = useState<FileEntry[]>([]);
  const [role, setRole] = useState('user');
  const [isImageFolder, setIsImageFolder] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  // Matches in every other folder. The ones in this folder are already on screen.
  const [elsewhere, setElsewhere] = useState<{ results: FileEntry[]; total: number; scanning: boolean } | null>(null);
  const [searchError, setSearchError] = useState('');

  // View mode
  const [viewMode, setViewMode] = useState<'list' | 'gallery'>('list');

  // Selection
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // Modals
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [showBulkDelete, setShowBulkDelete] = useState(false);
  const [moveTarget, setMoveTarget] = useState<string | null>(null);    // single file move
  const [copyTarget, setCopyTarget] = useState<string | null>(null);    // single file copy
  const [bulkMove, setBulkMove] = useState(false);
  const [bulkCopy, setBulkCopy] = useState(false);
  const [shareTarget, setShareTarget] = useState<string | null>(null);
  const [shareExpiry, setShareExpiry] = useState(60);
  const [shareLink, setShareLink] = useState('');
  const [sharePassword, setSharePassword] = useState('');
  const [shareError, setShareError] = useState('');

  // Drag-drop
  const dropRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const canWrite = ['admin', 'mod'].includes(role);

  // Build breadcrumb
  const breadcrumbs = folder
    ? folder.split('/').reduce<{ label: string; path: string }[]>((acc, part, i, arr) => {
        acc.push({ label: part, path: arr.slice(0, i + 1).join('/') });
        return acc;
      }, [])
    : [];

  // Only the newest request's answer is used, so a slow reply for a folder you've left can't overwrite this one.
  const loadSeq = useRef(0);
  const folderRef = useRef(folder);
  folderRef.current = folder;

  /** `quiet`: refresh in place, without the loading screen and without changing list/gallery. */
  function loadFiles({ quiet = false } = {}) {
    const n = ++loadSeq.current;
    const forFolder = folder;
    if (!quiet) setLoading(true);
    fetch(`/api/files/list?folder=${encodeURIComponent(forFolder)}`, { cache: 'no-store' })
      .then(async r => {
        if (r.status === 401) throw new Error('Not authenticated');
        if (!r.ok) {
          const j = await r.json().catch(() => null);
          throw new Error(j?.error || `Failed to load folder (${r.status})`);
        }
        return r.json();
      })
      .then(data => {
        if (n !== loadSeq.current) return;
        const entries: FileEntry[] = data.files.map((f: Omit<FileEntry, 'path'>) => ({
          ...f,
          path: forFolder ? `${forFolder}/${f.name}` : f.name,
        }));
        setFiles(entries);
        setRole(data.role);
        setIsImageFolder(data.isImageFolder);
        if (!quiet) setViewMode(data.isImageFolder ? 'gallery' : 'list');
        setError('');
        setLoading(false);
      })
      .catch((e: Error) => {
        if (n !== loadSeq.current) return;
        if (e.message === 'Not authenticated') router.push('/login');
        else { setError(e.message); setLoading(false); }
      });
  }

  // Always the latest loadFiles, so a delayed reload uses the folder on screen now, not the one when it was scheduled.
  const loadRef = useRef(loadFiles);
  loadRef.current = loadFiles;

  // Lots of uploads finish close together; reload once for the bunch rather than once per file.
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function scheduleReload() {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => { reloadTimer.current = null; loadRef.current({ quiet: true }); }, 400);
  }
  useEffect(() => () => { if (reloadTimer.current) clearTimeout(reloadTimer.current); }, []);

  // An upload, move, copy or delete finished somewhere: reload if it touched the folder on screen.
  useFilesChanged(folders => { if (folders.includes(folderRef.current)) scheduleReload(); });

  // Back to this tab (maybe after uploading from another device): pick up anything that changed.
  useEffect(() => {
    function onVisible() { if (document.visibilityState === 'visible') scheduleReload(); }
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setSearch('');
    setSelectionMode(false);
    setSelected(new Set());
    setError('');
    loadFiles();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder]);

  // Filtered files
  const filtered = search
    ? files.filter(f => f.name.toLowerCase().includes(search.toLowerCase()))
    : files;

  // Look in the other folders once typing pauses. `files` changes after any rename, move or delete, which searches again.
  const query = search.trim();
  useEffect(() => { setElsewhere(null); setSearchError(''); }, [query, folder]);
  useEffect(() => {
    if (query.length < 2) return;
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function look() {
      try {
        const res = await fetch(`/api/files/search?${new URLSearchParams({ q: query, folder })}`, { cache: 'no-store', signal: ctl.signal });
        if (res.status === 401) return router.push('/login');
        const data = await res.json().catch(() => null);
        if (!res.ok || !data) throw new Error(data?.error || `error ${res.status}`);
        if (ctl.signal.aborted) return;
        setElsewhere(data);
        setSearchError('');
        // The first search after a restart fills in as folders are read.
        if (data.scanning) timer = setTimeout(look, 2000);
      } catch (e) {
        if (!ctl.signal.aborted) setSearchError(`Couldn't search the other folders: ${e instanceof Error ? e.message : 'no connection'}`);
      }
    }
    timer = setTimeout(look, 300);
    return () => { ctl.abort(); clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, folder, files]);

  const imageFiles = filtered.filter(f => f.type === 'image');

  // Toggle select
  const toggleSelect = useCallback((path: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  function exitSelection() {
    setSelectionMode(false);
    setSelected(new Set());
  }

  // Bulk download
  function handleBulkDownload() {
    const paths = [...selected];
    paths.forEach((p, i) => {
      setTimeout(() => {
        const a = document.createElement('a');
        a.href = `/api/files/download?path=${encodeURIComponent(p)}`;
        a.download = p.split('/').pop() || p;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }, i * 200); // stagger slightly so browsers don't block multiple downloads
    });
  }

  // Bulk delete
  async function handleBulkDelete() {
    const paths = [...selected];
    const res = await fetch('/api/files/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    const data = await res.json().catch(() => ({}));
    setShowBulkDelete(false);
    exitSelection();
    loadFiles({ quiet: true });
    notifyChanged(paths.map(parentOf).filter(f => f !== folder));
    if (!res.ok) setError(data.error || `Delete failed (${res.status})`);
    else if (Array.isArray(data.errors) && data.errors.length) {
      setError(`Couldn't delete ${data.errors.length} of ${paths.length}: ${data.errors.slice(0, 3).map((e: unknown) => typeof e === 'string' ? e : JSON.stringify(e)).join('; ')}`);
    }
  }

  /** Starts a move or copy job. Its progress shows in the upload panel; folders on screen reload when it ends. */
  async function startJob(kind: 'move' | 'copy', paths: string[], dest: string) {
    const label = paths.length === 1 ? (paths[0].split('/').pop() || paths[0]) : `${paths.length} items`;
    const res = await fetch(`/api/files/${kind}-job`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths, dest, label }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.jobId) {
      setError(data.error || `Couldn't start the ${kind} (${res.status})`);
      return;
    }
    addOperation(data.jobId, label, kind, [...new Set([...paths.map(parentOf), dest])]);
  }

  async function handleMove(dest: string) {
    const paths = moveTarget ? [moveTarget] : [...selected];
    setMoveTarget(null);
    setBulkMove(false);
    exitSelection();
    await startJob('move', paths, dest);
  }

  async function handleCopy(dest: string) {
    const paths = copyTarget ? [copyTarget] : [...selected];
    setCopyTarget(null);
    setBulkCopy(false);
    exitSelection();
    await startJob('copy', paths, dest);
  }

  // Share
  async function handleShare() {
    const res = await fetch('/api/temp-shares/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: shareTarget, expiresIn: shareExpiry, password: sharePassword }),
    });
    const data = await res.json();
    setShareError(data.error ?? '');
    if (data.token) {
      setSharePassword('');
      const url = `${window.location.origin}/share?token=${data.token}`;
      setShareLink(url);
    }
  }

  // New folder
  const [newFolderMode, setNewFolderMode] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');

  async function handleNewFolder(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch('/api/files/new-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder, name: newFolderName }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(data.error || `Couldn't create the folder (${res.status})`);
      return;
    }
    setError('');
    setNewFolderMode(false);
    setNewFolderName('');
    loadFiles({ quiet: true });
  }

  // New file
  const [newFileMode, setNewFileMode] = useState(false);
  const [newFileName, setNewFileName] = useState('');

  async function handleNewFile(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch('/api/files/new-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder, name: newFileName }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(data.error || `Couldn't create the file (${res.status})`);
      return;
    }
    {
      const data = await res.json();
      setError('');
      setNewFileMode(false);
      setNewFileName('');
      const previewPath = (folder ? `${folder}/${data.name}` : data.name).split('/').map((s: string) => encodeURIComponent(s)).join('/');
      router.push(`/preview/${previewPath}`);
    }
  }

  // Drag and drop upload
  function handleDragOver(e: React.DragEvent) { e.preventDefault(); setDragging(true); }
  function handleDragLeave() { setDragging(false); }
  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
    if (!canWrite) return;
    const fileList = Array.from(e.dataTransfer.files);
    if (fileList.length > 0) {
      addFiles(fileList, folder);
    }
  }

  if (loading) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '60vh' }}>
        <div style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', animation: 'pulse 1.2s ease-in-out infinite' }}>
          Loading...
        </div>
      </div>
    );
  }

  return (
    <div
      className={`browser-root ${dragging ? 'drag-over' : ''}`}
      ref={dropRef}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Toolbar */}
      <div className="browser-toolbar">
        <div className="search-bar">
          <span className="search-icon">🔍</span>
          <input data-bwignore="true" data-1p-ignore="true" data-lpignore="true" autoComplete="off"
            type="text"
            placeholder="Search every folder..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>

        {canWrite && <a href="/trash" className="btn btn-ghost btn-sm trash-link" title="Deleted files, kept 30 days">🗑 Trash</a>}

        {/* View toggle */}
        <div className="view-toggle">
          <button
            className={`view-toggle-btn ${viewMode === 'list' ? 'active' : ''}`}
            onClick={() => setViewMode('list')}
            title="List view"
          >☰</button>
          <button
            className={`view-toggle-btn ${viewMode === 'gallery' ? 'active' : ''}`}
            onClick={() => setViewMode('gallery')}
            title="Gallery view"
          >⊞</button>
        </div>

        {/* Select toggle */}
        {canWrite && (
          <button
            className={`btn btn-sm ${selectionMode ? 'btn-secondary' : 'btn-ghost'}`}
            onClick={() => { if (selectionMode) exitSelection(); else setSelectionMode(true); }}
            style={selectionMode ? { borderColor: 'var(--primary-light)', color: 'var(--primary-light)' } : {}}
          >
            {selectionMode ? '✕ Cancel' : '☑ Select'}
          </button>
        )}

        {canWrite && (
          <>
            <button className="btn btn-ghost btn-sm" onClick={() => { setNewFolderMode(!newFolderMode); setNewFileMode(false); }}>
              📁+ Folder
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => { setNewFileMode(!newFileMode); setNewFolderMode(false); }}>
              📄+ File
            </button>
            <label className="btn btn-primary btn-sm" style={{ cursor: 'pointer' }}>
              ⬆ Upload
              <input
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={e => {
                  if (e.target.files?.length) {
                    addFiles(Array.from(e.target.files), folder);
                    e.target.value = '';
                  }
                }}
              />
            </label>
          </>
        )}
      </div>

      {/* New folder inline form */}
      {newFolderMode && (
        <form onSubmit={handleNewFolder} style={{ display: 'flex', gap: 8, marginBottom: 12, alignItems: 'center' }}>
          <input data-bwignore="true" data-1p-ignore="true" data-lpignore="true" autoComplete="off"
            className="form-input"
            value={newFolderName}
            onChange={e => setNewFolderName(e.target.value)}
            placeholder="New folder name"
            autoFocus
            style={{ maxWidth: 260, height: 36 }}
            required
          />
          <button type="submit" className="btn btn-primary btn-sm">Create</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNewFolderMode(false)}>Cancel</button>
        </form>
      )}

      {/* New file inline form */}
      {newFileMode && (
        <form onSubmit={handleNewFile} style={{ display: 'flex', gap: 8, marginBottom: 12, alignItems: 'center' }}>
          <input data-bwignore="true" data-1p-ignore="true" data-lpignore="true" autoComplete="off"
            className="form-input"
            value={newFileName}
            onChange={e => setNewFileName(e.target.value)}
            placeholder="filename.txt"
            autoFocus
            style={{ maxWidth: 260, height: 36 }}
            required
          />
          <button type="submit" className="btn btn-primary btn-sm">Create</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNewFileMode(false)}>Cancel</button>
        </form>
      )}

      {/* Breadcrumb */}
      <div className="breadcrumb">
        <Link href="/">Home</Link>
        {breadcrumbs.map((bc, i) => (
          <span key={bc.path} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <span className="breadcrumb-sep">/</span>
            {i === breadcrumbs.length - 1
              ? <span style={{ color: 'var(--text)' }}>{bc.label}</span>
              : <Link href={`/${bc.path.split('/').map(s => encodeURIComponent(s)).join('/')}`}>{bc.label}</Link>
            }
          </span>
        ))}
      </div>

      {error && <div className="flash flash-error" onClick={() => setError('')} title="Tap to dismiss">{error}</div>}

      {/* Empty state */}
      {filtered.length === 0 && !loading && (
        <div style={{ textAlign: 'center', padding: search ? '20px 0' : '64px 0', color: 'var(--text-muted)' }}>
          {!search && <div style={{ fontSize: '3rem', marginBottom: 16 }}>📂</div>}
          <p style={{ fontFamily: 'var(--font-mono)' }}>
            {search ? 'Nothing in this folder matches' : 'This folder is empty'}
          </p>
        </div>
      )}

      {/* File list */}
      {viewMode === 'list' && filtered.length > 0 && (
        <ul className="file-list">
          {filtered.map(file => (
            <FileItem
              key={file.path}
              file={file}
              folder={folder}
              role={role}
              selectionMode={selectionMode}
              selected={selected.has(file.path)}
              onToggleSelect={toggleSelect}
              onChanged={() => loadFiles({ quiet: true })}
              onOpenMoveModal={(path) => setMoveTarget(path)}
              onOpenCopyModal={(path) => setCopyTarget(path)}
              onOpenShareModal={(path) => { setShareTarget(path); setShareLink(''); }}
              onOpenImage={(path) => {
                const idx = imageFiles.findIndex(f => f.path === path);
                if (idx >= 0) setLightboxIndex(idx);
                else router.push(`/preview/${path.split('/').map(s => encodeURIComponent(s)).join('/')}`);
              }}
            />
          ))}
        </ul>
      )}

      {/* Gallery */}
      {viewMode === 'gallery' && filtered.length > 0 && (
        <GalleryView
          files={filtered}
          imageFiles={imageFiles}
          selected={selected}
          selectionMode={selectionMode}
          folder={folder}
          onToggleSelect={toggleSelect}
          onOpenImage={(i) => setLightboxIndex(i)}
        />
      )}

      {/* Matches in every other folder */}
      {query.length >= 2 && (
        <section className="search-elsewhere">
          <h2 className="search-elsewhere-title">In other folders</h2>
          {searchError ? <p className="flash flash-error">{searchError}</p>
            : !elsewhere ? <p className="search-elsewhere-note">Searching…</p>
            : (
              <>
                {elsewhere.scanning && <p className="search-elsewhere-note">Still reading your folders for the first time, so more may appear.</p>}
                {elsewhere.results.length === 0 && !elsewhere.scanning && <p className="search-elsewhere-note">No other files or folders match.</p>}
                <ul className="file-list">
                  {elsewhere.results.map(file => (
                    <FileItem
                      key={file.path}
                      file={file}
                      where={parentOf(file.path)}
                      folder={parentOf(file.path)}
                      role={role}
                      selectionMode={selectionMode}
                      selected={selected.has(file.path)}
                      onToggleSelect={toggleSelect}
                      onChanged={() => loadFiles({ quiet: true })}
                      onOpenMoveModal={(path) => setMoveTarget(path)}
                      onOpenCopyModal={(path) => setCopyTarget(path)}
                      onOpenShareModal={(path) => { setShareTarget(path); setShareLink(''); }}
                    />
                  ))}
                </ul>
                {elsewhere.total > elsewhere.results.length && (
                  <p className="search-elsewhere-note">Showing {elsewhere.results.length} of {elsewhere.total.toLocaleString()}. Type more to narrow it down.</p>
                )}
              </>
            )}
        </section>
      )}

      {/* Selection bar */}
      {selectionMode && (
        <SelectionBar
          count={selected.size}
          onDelete={() => setShowBulkDelete(true)}
          onMove={() => setBulkMove(true)}
          onCopy={() => setBulkCopy(true)}
          onDownload={handleBulkDownload}
          onCancel={exitSelection}
        />
      )}

      {/* Lightbox */}
      {lightboxIndex !== null && (
        <Lightbox
          images={imageFiles.map(f => ({ name: f.name, path: f.path }))}
          initialIndex={lightboxIndex}
          folder={folder}
          onClose={() => setLightboxIndex(null)}
          onDeleted={(path) => {
            setFiles(prev => prev.filter(f => f.path !== path));
            scheduleReload();
            const remaining = imageFiles.filter(f => f.path !== path);
            if (remaining.length === 0) setLightboxIndex(null);
          }}
        />
      )}

      {/* Bulk delete modal */}
      {showBulkDelete && (
        <DeleteModal
          items={[...selected]}
          onConfirm={handleBulkDelete}
          onCancel={() => setShowBulkDelete(false)}
        />
      )}

      {/* Move modal (single or bulk) */}
      {(moveTarget || bulkMove) && (
        <FolderTreePicker
          action="Move"
          onConfirm={(dest) => handleMove(dest)}
          onCancel={() => { setMoveTarget(null); setBulkMove(false); }}
        />
      )}

      {/* Copy modal (single or bulk) */}
      {(copyTarget || bulkCopy) && (
        <FolderTreePicker
          action="Copy"
          onConfirm={(dest) => handleCopy(dest)}
          onCancel={() => { setCopyTarget(null); setBulkCopy(false); }}
        />
      )}

      {/* Temp share modal */}
      {shareTarget && (
        <div className="modal-overlay" onClick={() => { setShareTarget(null); setShareLink(''); }}>
          <div className="modal-card" onClick={e => e.stopPropagation()}>
            <h2 className="modal-title">🔗 Temp Share</h2>
            <p className="modal-body">
              Share <strong>{shareTarget.split('/').pop()}</strong> with a time-limited link.
            </p>
            {!shareLink ? (
              <>
                <div className="form-group" style={{ marginBottom: 20 }}>
                  <label className="form-label">Expires in (minutes)</label>
                  <input data-bwignore="true" data-1p-ignore="true" data-lpignore="true" autoComplete="off"
                    type="number"
                    min={1}
                    value={shareExpiry}
                    onChange={e => setShareExpiry(Number(e.target.value))}
                    className="form-input"
                  />
                </div>
                <div className="form-group" style={{ marginBottom: 20 }}>
                  <label className="form-label" htmlFor="share-password">Password (optional)</label>
                  <input data-bwignore="true" data-1p-ignore="true" data-lpignore="true" id="share-password" type="text" autoComplete="off" maxLength={72} value={sharePassword}
                    onChange={e => setSharePassword(e.target.value)} className="form-input" placeholder="Leave empty for no password" />
                  <span className="ops-hint" style={{ display: 'block', marginTop: 6 }}>With a password, the link shows nothing, not even the file name, until it&apos;s typed in. Send the password separately.</span>
                </div>
                {shareError && <p className="ops-bad" style={{ marginBottom: 12 }}>{shareError}</p>}
                <div className="modal-actions">
                  <button className="btn btn-ghost" onClick={() => setShareTarget(null)}>Cancel</button>
                  <button className="btn btn-primary" onClick={handleShare}>Generate Link</button>
                </div>
              </>
            ) : (
              <>
                <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-bright)', borderRadius: 'var(--radius-sm)', padding: 12, marginBottom: 16 }}>
                  <p style={{ fontFamily: 'var(--font-mono)', fontSize: '0.78rem', color: 'var(--text-muted)', wordBreak: 'break-all' }}>{shareLink}</p>
                </div>
                <div className="modal-actions">
                  <button className="btn btn-secondary" onClick={() => navigator.clipboard?.writeText(shareLink)}>Copy Link</button>
                  <button className="btn btn-ghost" onClick={() => { setShareTarget(null); setShareLink(''); }}>Done</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Status bar */}
      {!loading && (
        <div className="browser-statusbar">
          {(() => {
            const folders = files.filter(f => f.isDir).length;
            const fileCount = files.filter(f => !f.isDir).length;
            const parts = [];
            if (folders > 0) parts.push(`${folders} folder${folders !== 1 ? 's' : ''}`);
            if (fileCount > 0) parts.push(`${fileCount} file${fileCount !== 1 ? 's' : ''}`);
            const total = parts.length > 0 ? parts.join(', ') : '0 items';
            if (search && filtered.length !== files.length) {
              return <>{filtered.length} of {total} shown</>;
            }
            return <>{total}</>;
          })()}
        </div>
      )}
    </div>
  );
}

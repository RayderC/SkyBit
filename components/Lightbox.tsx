'use client';
import { useEffect, useRef, useState, useCallback } from 'react';
import DeleteModal from './DeleteModal';

interface Props {
  images: { name: string; path: string }[];
  initialIndex: number;
  folder: string;
  onClose: () => void;
  onDeleted: (path: string) => void;
}

export default function Lightbox({ images, initialIndex, folder, onClose, onDeleted }: Props) {
  const [index, setIndex] = useState(initialIndex);
  const [showDelete, setShowDelete] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(false);
  const touchStartX = useRef<number | null>(null);

  const current = images[index];
  const imgUrl = `/api/files/download?path=${encodeURIComponent(current.path)}`;

  const prev = useCallback(() => setIndex(i => (i > 0 ? i - 1 : images.length - 1)), [images.length]);
  const next = useCallback(() => setIndex(i => (i < images.length - 1 ? i + 1 : 0)), [images.length]);

  // Reset loading state when the image changes
  useEffect(() => { setImageLoaded(false); }, [index]);

  // Keyboard navigation
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft') prev();
      if (e.key === 'ArrowRight') next();
    }
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [onClose, prev, next]);

  // Preload the next and previous images so navigation feels instant
  useEffect(() => {
    const toPreload = [index - 1, index + 1].filter(i => i >= 0 && i < images.length);
    toPreload.forEach(i => {
      const img = new window.Image();
      img.src = `/api/files/download?path=${encodeURIComponent(images[i].path)}`;
    });
  }, [index, images]);

  async function handleDelete() {
    const path = current.path;
    const res = await fetch('/api/files/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    if (!res.ok && res.status !== 404) {
      const data = await res.json().catch(() => ({}));
      setShowDelete(false);
      alert(`Couldn't delete ${current.name}: ${data.error || `error ${res.status}`}`);
      return;
    }
    onDeleted(path);
    if (images.length <= 1) { onClose(); return; }
    setIndex(i => Math.min(i, images.length - 2));
    setShowDelete(false);
  }

  function handleTouchStart(e: React.TouchEvent) {
    touchStartX.current = e.touches[0].clientX;
  }
  function handleTouchEnd(e: React.TouchEvent) {
    if (touchStartX.current === null) return;
    const delta = e.changedTouches[0].clientX - touchStartX.current;
    if (delta < -50) next();
    if (delta > 50) prev();
    touchStartX.current = null;
  }

  return (
    <>
      <div
        className="lightbox-overlay"
        onClick={onClose}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        {/* Corner close button */}
        <button
          className="lightbox-close-corner"
          onClick={e => { e.stopPropagation(); onClose(); }}
          aria-label="Close"
        >
          ✕
        </button>

        {/* Image area */}
        <div className="lightbox-body" onClick={e => e.stopPropagation()}>
          {images.length > 1 && (
            <button className="lightbox-arrow left" onClick={prev} aria-label="Previous">‹</button>
          )}

          {/* Loading skeleton — visible until the image fires onLoad */}
          {!imageLoaded && (
            <div className="lightbox-skeleton" aria-hidden="true" />
          )}

          <img
            key={current.path}
            src={imgUrl}
            alt={current.name}
            className="lightbox-img"
            draggable={false}
            onLoad={() => setImageLoaded(true)}
            style={{ opacity: imageLoaded ? 1 : 0, transition: 'opacity 0.2s ease' }}
          />

          {images.length > 1 && (
            <button className="lightbox-arrow right" onClick={next} aria-label="Next">›</button>
          )}

          {images.length > 1 && (
            <div className="lightbox-counter">
              {index + 1} / {images.length}
            </div>
          )}
        </div>

        {/* Footer — close, filename, download, delete */}
        <div className="lightbox-footer" onClick={e => e.stopPropagation()}>
          <button className="btn btn-ghost btn-sm" onClick={onClose} style={{ flexShrink: 0 }}>✕ Close</button>
          <span className="lightbox-filename" style={{ flex: 1, textAlign: 'left', marginLeft: 12 }}>{current.name}</span>
          <a
            href={imgUrl}
            download={current.name}
            className="btn btn-secondary btn-sm"
            onClick={e => e.stopPropagation()}
          >
            Download
          </a>
          <button className="btn btn-danger btn-sm" onClick={() => setShowDelete(true)}>
            Delete
          </button>
        </div>
      </div>

      {showDelete && (
        <DeleteModal
          items={[current.path]}
          onConfirm={handleDelete}
          onCancel={() => setShowDelete(false)}
        />
      )}
    </>
  );
}

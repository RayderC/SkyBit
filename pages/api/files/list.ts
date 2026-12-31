export const config = { api: { responseLimit: false } };

import type { NextApiRequest, NextApiResponse } from 'next';
import { getSession } from '@/lib/session';
import { resolveSafePath, getFileType, detectImageFolder, formatSize, ensureBaseDir, BASE_DIR, HIDDEN_ROOT_NAMES } from '@/lib/fs';
import fs from 'fs';
import path from 'path';
import { keepFresh, refreshFolder } from '@/lib/search';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  // Folder contents change all the time; never let a browser or Cloudflare hand back an old copy.
  res.setHeader('Cache-Control', 'no-store');
  const session = await getSession(req, res);
  if (!session.userId) return res.status(401).json({ error: 'Unauthorized' });

  ensureBaseDir();

  const folder = (req.query.folder as string) || '';

  try {
    const dirPath = resolveSafePath(folder);
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      return res.status(404).json({ error: 'Folder not found' });
    }

    // The trash and unfinished uploads live in the root folder but aren't shown there.
    const entries = (await fs.promises.readdir(dirPath, { withFileTypes: true })).filter(e => !(dirPath === BASE_DIR && HIDDEN_ROOT_NAMES.has(e.name)));
    const files = (await Promise.all(
      entries.map(async (e) => {
        const fullPath = path.join(dirPath, e.name);
        let size: number | null = null;
        let modified = '';
        try {
          const stat = await fs.promises.stat(fullPath);
          size = e.isDirectory() ? null : stat.size;
          modified = stat.mtime.toISOString();
        } catch { /* ignore */ }
        return {
          name: e.name,
          isDir: e.isDirectory(),
          type: e.isDirectory() ? 'folder' : getFileType(e.name),
          size,
          sizeFormatted: size != null ? formatSize(size) : null,
          modified,
        };
      })
    ))
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        // numeric: true gives Windows Explorer-style natural sort
        // so "img2.jpg" sorts before "img10.jpg" instead of after
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
      });

    const isImageFolder = detectImageFolder(files.map((f) => ({ name: f.name, isDir: f.isDir })));

    res.json({ files, isImageFolder, role: session.role, folder });

    // Search keeps the names of everything in memory: get that going, and tell it what's in this folder now.
    keepFresh();
    refreshFolder(path.relative(BASE_DIR, dirPath).replace(/\\/g, '/')).catch(() => {});
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : 'Error';
    res.status(400).json({ error: msg });
  }
}

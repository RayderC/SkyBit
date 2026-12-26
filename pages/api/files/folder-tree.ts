import type { NextApiRequest, NextApiResponse } from 'next';
import { getSession } from '@/lib/session';
import { BASE_DIR, ensureBaseDir } from '@/lib/fs';
import fs from 'fs';
import path from 'path';

interface FolderNode {
  name: string;
  path: string;
  children: FolderNode[];
}

const MAX_DEPTH = 7;
const AT_ONCE = 16;

/** Reads the folders level by level, a few at a time, so other requests are answered in between. */
async function buildTree(root: string): Promise<FolderNode[]> {
  const top: FolderNode = { name: '', path: '', children: [] };
  let level = [top];
  for (let depth = 0; depth < MAX_DEPTH && level.length; depth++) {
    const next: FolderNode[] = [];
    for (let i = 0; i < level.length; i += AT_ONCE) {
      await Promise.all(level.slice(i, i + AT_ONCE).map(async (node) => {
        try {
          const entries = await fs.promises.readdir(path.join(root, node.path), { withFileTypes: true });
          node.children = entries
            .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
            .map((e) => ({ name: e.name, path: node.path ? `${node.path}/${e.name}` : e.name, children: [] }));
        } catch { /* unreadable: shown without subfolders */ }
      }));
    }
    for (const node of level) next.push(...node.children);
    level = next;
  }
  return top.children;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const session = await getSession(req, res);
  if (!session.userId) return res.status(401).json({ error: 'Unauthorized' });

  ensureBaseDir();

  const tree: FolderNode = {
    name: 'Home',
    path: '',
    children: await buildTree(BASE_DIR),
  };

  res.json(tree);
}

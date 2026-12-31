import type { NextApiRequest, NextApiResponse } from 'next';
import { getSession } from '@/lib/session';
import { MIN_QUERY, search } from '@/lib/search';

/** Finds files and folders by name in every folder. `folder` is the one on screen, whose own files are left out. */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).end();
  const session = await getSession(req, res);
  if (!session.userId) return res.status(401).json({ error: 'Unauthorized' });

  const { q, folder } = req.query;
  if (typeof q !== 'string' || q.length > 200) return res.status(400).json({ error: 'Invalid search' });
  if (q.trim().length < MIN_QUERY) return res.json({ results: [], total: 0, scanning: false });
  res.json(await search(q, typeof folder === 'string' ? folder : null));
}

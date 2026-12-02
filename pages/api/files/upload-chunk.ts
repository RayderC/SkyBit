// One piece of a file being uploaded in pieces (see lib/chunkUpload.ts).
//   POST   ?id=&offset=&total=&name=&folder=   body: the raw bytes of the piece
//          → { received } while more is wanted, { done: true, name } after the last piece,
//            409 { received } when offset isn't where the server is up to (the browser carries on from there)
//   DELETE ?id=   gives up on an upload and throws its pieces away
import type { NextApiRequest, NextApiResponse } from 'next';
import fs from 'fs';
import path from 'path';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { checkCsrf } from '@/lib/csrf';
import { getSession } from '@/lib/session';
import { resolveSafePath, getUniquePath, isSafeName } from '@/lib/fs';
import {
  isUploadId, readMeta, startUpload, receivedBytes, finishUpload, cancelUpload, partPath,
} from '@/lib/chunkUpload';

export const config = { api: { bodyParser: false, responseLimit: false } };

/** Uploads with a piece being written right now. A retry that arrives meanwhile waits its turn. */
const busy = new Set<string>();

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  // Answering before the piece has been read: throw the rest of it away and close this connection,
  // or the unread bytes would be taken as the start of the next request on it and break that one.
  const reply = (status: number, body: object) => {
    if (!req.complete) {
      res.setHeader('Connection', 'close');
      req.resume();
    }
    return res.status(status).json(body);
  };

  if (req.method !== 'POST' && req.method !== 'DELETE') return reply(405, { error: 'Method not allowed' });
  if (!checkCsrf(req)) return reply(403, { error: 'Forbidden' });

  const session = await getSession(req, res);
  if (!session.userId || !['admin', 'mod'].includes(session.role!)) {
    return reply(403, { error: 'Forbidden' });
  }

  const id = req.query.id;
  if (!isUploadId(id)) return reply(400, { error: 'Bad upload id' });
  const meta = readMeta(id);
  if (meta && meta.userId !== session.userId) return reply(404, { error: 'Upload not found' });

  if (req.method === 'DELETE') {
    if (!busy.has(id)) cancelUpload(id);
    return reply(200, { ok: true });
  }

  const offset = Number(req.query.offset);
  const total = Number(req.query.total);
  const name = path.basename(String(req.query.name ?? '').replace(/\\/g, '/'));
  const folder = String(req.query.folder ?? '');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(total) || total < 0 || offset > total) {
    return reply(400, { error: 'Bad offset or size' });
  }
  if (!isSafeName(name)) return reply(400, { error: 'Invalid file name' });
  try { resolveSafePath(folder); } catch { return reply(400, { error: 'Invalid folder' }); }

  if (busy.has(id)) return reply(423, { error: 'Still writing the last piece', received: receivedBytes(id) });

  let upload = meta;
  if (!upload) {
    // Only the first piece can start an upload. Anything later with no upload behind it was thrown away.
    if (offset !== 0) return reply(404, { error: 'Upload not found' });
    upload = { userId: session.userId, name, folder, total, startedAt: new Date().toISOString() };
    startUpload(id, upload);
  } else if (upload.total !== total || upload.name !== name || upload.folder !== folder) {
    return reply(400, { error: "That doesn't match the upload it belongs to" });
  }
  // The last piece got here before, but its answer was lost on the way back.
  if (upload.doneName) return reply(200, { done: true, name: upload.doneName, received: total });

  const have = receivedBytes(id);
  if (offset !== have) return reply(409, { received: have });

  busy.add(id);
  try {
    let written = 0;
    const limit = total - offset;
    const guard = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        written += chunk.length;
        if (written > limit) cb(new Error('More data than the file size'));
        else cb(null, chunk);
      },
    });
    try {
      await pipeline(req, guard, fs.createWriteStream(partPath(id), { flags: 'a' }));
    } catch (err) {
      const tooBig = err instanceof Error && err.message === 'More data than the file size';
      if (tooBig) {
        // Drop the bad piece so the file stays exactly what was sent before it.
        await fs.promises.truncate(partPath(id), offset).catch(() => {});
        if (!res.destroyed) reply(400, { error: err.message, received: offset });
        return;
      }
      // The connection dropped mid-piece. What arrived is kept; the browser resumes from there.
      if (!res.destroyed) res.status(409).json({ received: receivedBytes(id) });
      return;
    }

    const received = receivedBytes(id);
    if (received < total) return res.json({ received });

    // Last piece: put the file where it was meant to go, under a new name if that one is taken.
    let destDir: string;
    try {
      destDir = resolveSafePath(folder);
      fs.mkdirSync(destDir, { recursive: true });
    } catch {
      return res.status(400).json({ error: 'Invalid folder' });
    }
    const dest = getUniquePath(path.join(destDir, name));
    await finishUpload(id, upload, dest);
    res.json({ done: true, name: path.basename(dest), received });
  } catch (err) {
    console.error('[upload-chunk]', err);
    if (!res.destroyed) res.status(500).json({ error: err instanceof Error ? err.message : 'Upload failed' });
  } finally {
    busy.delete(id);
  }
}

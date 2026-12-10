import * as api from './api';
import { copyImage, newImagePath } from './images';

/** Duplicates a board (rows via SQL, image files via Storage copy). Returns the new board id. */
export async function duplicateBoardWithImages(
  sourceId: string, name: string, onProgress?: (done: number, total: number) => void,
): Promise<{ boardId: string; failed: number }> {
  const rows = await api.duplicateBoard(sourceId, name);
  const boardId = rows[0]?.new_board;
  if (!boardId) throw new Error('Duplicate failed');
  const work = rows.filter((r): r is { new_board: string; friend_id: string; source_path: string } => !!r.friend_id && !!r.source_path);
  let done = 0;
  let failed = 0;
  onProgress?.(0, work.length);

  const queue = [...work];
  const worker = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      try {
        const ext = r.source_path.split('.').pop() ?? 'webp';
        const dest = newImagePath(boardId, ext);
        await copyImage(r.source_path, dest);
        await api.updateFriendRow(r.friend_id, { image_path: dest }, 1);
      } catch {
        failed += 1;
      }
      done += 1;
      onProgress?.(done, work.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, work.length) }, worker));
  return { boardId, failed };
}

import * as api from './api';
import { copyImage, newImagePath } from './images';

/** Duplicates a board (rows via SQL, image files via Storage copy). Returns the new board id. */
export async function duplicateBoardWithImages(
  sourceId: string, name: string, requestId: string, onProgress?: (done: number, total: number) => void,
): Promise<{ boardId: string; failed: number }> {
  const rows = await api.duplicateBoard(sourceId, name, requestId);
  const boardId = rows[0]?.new_board;
  if (!boardId) throw new Error('Duplicate failed');
  const allWork = rows.filter((r): r is { new_board: string; friend_id: string; source_path: string } => !!r.friend_id && !!r.source_path);

  // A retry reuses the same request id, so the board may already exist. Skip
  // friends whose image was copied and committed before the response was lost.
  const currentPaths = await api.getFriendImagePaths(allWork.map((r) => r.friend_id));
  const work = allWork.filter((r) => !currentPaths[r.friend_id]);
  let done = allWork.length - work.length;
  let failed = 0;
  onProgress?.(done, allWork.length);
  if (!work.length) return { boardId, failed };

  const queue = [...work];
  const worker = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      const ext = r.source_path.split('.').pop() ?? 'webp';
      const dest = newImagePath(boardId, ext);
      try {
        await copyImage(r.source_path, dest);
        await api.updateFriendRow(r.friend_id, { image_path: dest }, 1);
      } catch {
        // The copy may have landed before the row update failed.
        void api.requestStorageCleanup(boardId, [dest]).catch(() => undefined);
        failed += 1;
      }
      done += 1;
      onProgress?.(done, allWork.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, work.length) }, worker));
  return { boardId, failed };
}

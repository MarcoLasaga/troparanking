import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, ImagePlus, Loader2, UserPlus, X } from 'lucide-react';
import { useBoard, type UploadItemState } from '@/hooks/BoardContext';
import { Dialog } from '@/components/ui/Dialog';
import { Button, IconButton } from '@/components/ui/Button';
import { TextInput } from '@/components/ui/Field';
import { useToast } from '@/components/ui/Toast';
import { validateImage } from '@/lib/images';
import { friendNameSchema, firstError } from '@/lib/schemas';

interface Row {
  key: string;
  file: File;
  name: string;
  problem: string | null;
  status: UploadItemState | null;
}

const MAX_BATCH = 100;

function nameFromFile(f: File) {
  const base = f.name.replace(/\.[^.]+$/, '').replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (base ? base.charAt(0).toUpperCase() + base.slice(1) : 'Friend').slice(0, 60);
}

export function AddFriendsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { actions } = useBoard();
  const toast = useToast();
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [limitNotice, setLimitNotice] = useState<string | null>(null);
  const [quickName, setQuickName] = useState('');
  const [quickError, setQuickError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const rowsRef = useRef<Row[]>([]);
  rowsRef.current = rows;

  const previews = useMemo(() => new Map(rows.map((r) => [r.key, URL.createObjectURL(r.file)])), [rows]);
  useEffect(() => () => previews.forEach((u) => URL.revokeObjectURL(u)), [previews]);
  useEffect(() => {
    if (!open) {
      setRows([]);
      setLimitNotice(null);
      setQuickName('');
      setQuickError(null);
    }
  }, [open]);

  const addFiles = (list: FileList | File[]) => {
    const incoming = Array.from(list);
    const room = Math.max(0, MAX_BATCH - rowsRef.current.length);
    if (incoming.length > room) {
      const kept = Math.min(incoming.length, room);
      const dropped = incoming.length - kept;
      const droppedText = dropped === 1 ? '1 was not added' : `${dropped} were not added`;
      const notice = room === 0
        ? `This list already has ${MAX_BATCH} pictures, the limit for one add. Remove one before adding more.`
        : `You selected ${incoming.length} pictures. Only the first ${kept} were kept (up to ${MAX_BATCH} per add); ${droppedText}.`;
      setLimitNotice(notice);
      toast.push(notice, 'info');
    } else {
      setLimitNotice(null);
    }
    const next = incoming.slice(0, room).map<Row>((file) => ({
      key: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 7)}`,
      file, name: nameFromFile(file), problem: validateImage(file), status: null,
    }));
    const combined = [...rowsRef.current, ...next];
    rowsRef.current = combined;
    setRows(combined);
  };

  const valid = rows.filter((r) => !r.problem && r.status?.state !== 'done');
  const doneCount = rows.filter((r) => r.status?.state === 'done').length;

  const start = async () => {
    const batch = valid.filter((r) => !firstError(friendNameSchema.safeParse(r.name)));
    if (batch.length !== valid.length) toast.push('Every picture needs a name.', 'error');
    if (!batch.length) return;
    setBusy(true);
    const keys = batch.map((r) => r.key);
    const created = await actions.addFriends(
      batch.map((r) => r.file),
      (i, s) => setRows((cur) => cur.map((r) => (r.key === keys[i] ? { ...r, status: s } : r))),
      batch.map((r) => r.name),
    );
    setBusy(false);
    if (created === batch.length) {
      toast.push(created === 1 ? 'Friend added.' : `${created} friends added to Not ranked.`, 'success');
      onClose();
    } else {
      setRows((cur) => cur.filter((r) => r.status?.state !== 'done'));
      if (created > 0) toast.push(`${created} added. Some pictures failed, see the list.`, 'info');
    }
  };

  const addQuick = async () => {
    const err = firstError(friendNameSchema.safeParse(quickName));
    if (err) return setQuickError(err);
    try {
      await actions.addFriendByName(quickName.trim());
      setQuickName('');
      toast.push('Friend added.', 'success');
    } catch { /* toast shown */ }
  };

  const closeIfIdle = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);

  return (
    <Dialog
      open={open}
      onClose={closeIfIdle}
      title="Add friends"
      description={'Pick up to ' + MAX_BATCH + ' pictures at a time. Each one becomes a friend in Not ranked.'}
      size="lg"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!valid.length} icon={<UserPlus size={15} />} onClick={start}>
            {valid.length ? `Add ${valid.length} ${valid.length === 1 ? 'friend' : 'friends'}` : 'Add friends'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => { e.preventDefault(); setDragOver(false); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); }}
          className={`flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center transition-colors ${
            dragOver ? 'border-accent bg-accent/5' : 'border-line'
          }`}
        >
          <ImagePlus size={22} className="text-muted" />
          <p className="text-sm">Drop pictures here, or</p>
          <input
            ref={input} type="file" multiple accept="image/jpeg,image/png,image/webp" className="hidden"
            onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }}
          />
          <Button size="sm" disabled={busy} onClick={() => input.current?.click()} data-autofocus>Choose pictures</Button>
          <p className="text-xs text-muted">
            Up to {MAX_BATCH} pictures per add. JPG, PNG or WEBP up to 15 MB each. Large photos are resized automatically.
          </p>
        </div>

        {limitNotice && (
          <p
            data-testid="bulk-limit-notice"
            className="rounded-md border border-line bg-sunken px-3 py-2 text-[12px] leading-snug text-muted"
          >
            {limitNotice}
          </p>
        )}

        {rows.length > 0 && (
          <div>
            <p className="mb-2 text-xs text-muted">
              {busy ? `${doneCount} of ${rows.length} uploaded` : `${rows.length} selected. Rename anyone before adding, or later by clicking their card.`}
            </p>
            <ul className="grid max-h-[40dvh] gap-2 overflow-y-auto sm:grid-cols-2">
              {rows.map((r) => (
                <li key={r.key} className="flex items-center gap-2.5 rounded-lg border border-line p-2">
                  <img src={previews.get(r.key)} alt="" className="h-12 w-10 shrink-0 rounded object-cover" />
                  <div className="min-w-0 flex-1">
                    <TextInput
                      aria-label="Name" value={r.name} maxLength={60} disabled={busy || r.status?.state === 'done'}
                      className="h-8 px-2 text-[13px]"
                      onChange={(e) => setRows((cur) => cur.map((x) => (x.key === r.key ? { ...x, name: e.target.value } : x)))}
                    />
                    {r.problem ? (
                      <p className="mt-1 flex items-center gap-1 text-[11px] text-danger"><AlertCircle size={11} /> {r.problem}</p>
                    ) : r.status?.state === 'error' ? (
                      <p className="mt-1 flex items-center gap-1 text-[11px] text-danger"><AlertCircle size={11} /> {r.status.error}</p>
                    ) : r.status && r.status.state !== 'queued' ? (
                      <div className="mt-1.5 h-1 overflow-hidden rounded bg-sunken">
                        <div className="h-full bg-accent transition-all" style={{ width: `${Math.round((r.status.state === 'done' ? 1 : r.status.progress) * 100)}%` }} />
                      </div>
                    ) : null}
                  </div>
                  {r.status?.state === 'done' ? <Check size={16} className="text-accent" />
                    : r.status?.state === 'uploading' || r.status?.state === 'preparing' ? <Loader2 size={16} className="animate-spin text-muted" />
                    : <IconButton label="Remove from list" size="sm" disabled={busy} onClick={() => setRows((c) => c.filter((x) => x.key !== r.key))}><X size={14} /></IconButton>}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="border-t border-line pt-4">
          <p className="mb-2 text-[13px] font-medium">Add someone without a picture</p>
          <div className="flex gap-2">
            <TextInput
              value={quickName} maxLength={60} placeholder="Name" aria-label="Name"
              onChange={(e) => { setQuickName(e.target.value); setQuickError(null); }}
              onKeyDown={(e) => e.key === 'Enter' && void addQuick()}
            />
            <Button onClick={addQuick} disabled={!quickName.trim() || busy}>Add</Button>
          </div>
          {quickError && <p className="mt-1.5 text-xs text-danger">{quickError}</p>}
        </div>
      </div>
    </Dialog>
  );
}

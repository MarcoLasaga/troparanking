import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { useBoard } from '@/hooks/BoardContext';
import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Field, TextInput } from '@/components/ui/Field';
import { TIER_SWATCHES, inkFor } from '@/lib/colors';
import { tierSchema, firstError } from '@/lib/schemas';

interface Props {
  open: boolean;
  /** undefined = create a new tier */
  tierId?: string;
  onClose: () => void;
}

export function TierDialog({ open, tierId, onClose }: Props) {
  const { tiers, actions, friendsByTier } = useBoard();
  const tier = tierId ? tiers.find((t) => t.id === tierId) : undefined;
  const index = tier ? tiers.findIndex((t) => t.id === tier.id) : -1;
  const [name, setName] = useState('');
  const [label, setLabel] = useState('');
  const [color, setColor] = useState(TIER_SWATCHES[0]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (tier) { setName(tier.name); setLabel(tier.label); setColor(tier.color); }
    else { setName(''); setLabel(''); setColor(TIER_SWATCHES[tiers.length % TIER_SWATCHES.length]); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tierId]);

  const save = async () => {
    const parsed = tierSchema.safeParse({ name, label, color });
    if (!parsed.success) return setError(firstError(parsed));
    setSaving(true);
    try {
      if (tier) await actions.updateTier(tier.id, parsed.data);
      else await actions.addTier(parsed.data);
      onClose();
    } catch { /* toast shown */ } finally { setSaving(false); }
  };

  const affected = tier ? (friendsByTier.get(tier.id) ?? []).length : 0;

  return (
    <>
      <Dialog
        open={open && (!tierId || !!tier)}
        onClose={onClose}
        title={tier ? 'Edit tier' : 'Add a tier'}
        footer={
          <>
            {tier && <Button variant="danger" icon={<Trash2 size={15} />} className="mr-auto" onClick={() => setConfirmDelete(true)}>Delete</Button>}
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="primary" loading={saving} onClick={save}>{tier ? 'Save changes' : 'Add tier'}</Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="flex h-16 items-center gap-4 rounded-lg px-4" style={{ background: color, color: inkFor(color) }} aria-hidden="true">
            <span className="text-3xl font-bold tracking-tight">{name || '?'}</span>
            <span className="truncate text-sm font-semibold">{label}</span>
          </div>
          <div className="grid grid-cols-[96px_1fr] gap-3">
            <Field label="Letter" error={error}>
              <TextInput value={name} maxLength={12} onChange={(e) => { setName(e.target.value); setError(null); }} data-autofocus />
            </Field>
            <Field label="Label">
              <TextInput value={label} maxLength={40} placeholder="e.g. LEGENDARY" onChange={(e) => setLabel(e.target.value)} />
            </Field>
          </div>
          <div>
            <span className="mb-1.5 block text-[13px] font-medium">Colour</span>
            <div className="flex flex-wrap items-center gap-2">
              {TIER_SWATCHES.map((c) => (
                <button
                  key={c} type="button" aria-label={`Colour ${c}`} aria-pressed={color.toLowerCase() === c.toLowerCase()}
                  onClick={() => setColor(c)}
                  className={`h-7 w-7 rounded-full ring-offset-2 ring-offset-surface transition-shadow ${color.toLowerCase() === c.toLowerCase() ? 'ring-2 ring-fg' : 'ring-1 ring-black/10'}`}
                  style={{ background: c }}
                />
              ))}
              <label className="ml-1 flex items-center gap-2 text-xs text-muted">
                Custom
                <input type="color" value={color} onChange={(e) => setColor(e.target.value.toUpperCase())} className="h-7 w-9 cursor-pointer rounded border border-line bg-transparent p-0.5" aria-label="Custom colour" />
              </label>
            </div>
          </div>
          {tier && (
            <div className="flex items-center gap-2 border-t border-line pt-4">
              <span className="mr-auto text-[13px] font-medium">Position</span>
              <Button size="sm" icon={<ArrowUp size={14} />} disabled={index <= 0} onClick={() => void actions.moveTier(tier.id, -1)}>Move up</Button>
              <Button size="sm" icon={<ArrowDown size={14} />} disabled={index >= tiers.length - 1} onClick={() => void actions.moveTier(tier.id, 1)}>Move down</Button>
            </div>
          )}
        </div>
      </Dialog>
      <ConfirmDialog
        open={confirmDelete}
        danger
        title="Delete this tier?"
        message={affected ? `The ${affected} ${affected === 1 ? 'friend' : 'friends'} in this tier will move back to Not ranked. This cannot be undone.` : 'This tier is empty. This cannot be undone.'}
        confirmLabel="Delete tier"
        onClose={() => setConfirmDelete(false)}
        onConfirm={async () => { if (tier) { try { await actions.removeTier(tier.id); onClose(); } catch { /* toast shown */ } } }}
      />
    </>
  );
}

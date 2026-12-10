import { Loader2 } from 'lucide-react';
export const Spinner = ({ size = 20 }: { size?: number }) => <Loader2 size={size} className="animate-spin text-muted" aria-label="Loading" />;

import { useRef } from 'react';
import { Portrait } from '@/components/ui/Portrait';
import { useBoard } from '@/hooks/BoardContext';
import type { Friend } from '@/types';

export function FriendImage({ friend, className = '' }: { friend: Friend; className?: string }) {
  const { imageUrl, refreshImage } = useBoard();
  const retried = useRef(false);
  const url = imageUrl(friend.image_path);

  if (!friend.image_path) return <div className={`h-full w-full ${className}`}><Portrait seed={friend.id} /></div>;
  if (!url) return <div className={`h-full w-full animate-pulseSoft bg-sunken ${className}`} aria-hidden="true" />;
  return (
    <img
      src={url}
      alt=""
      draggable={false}
      loading="lazy"
      crossOrigin="anonymous"
      onError={() => {
        if (retried.current) return;
        retried.current = true;
        refreshImage(friend.image_path as string);
      }}
      className={`h-full w-full object-cover ${className}`}
    />
  );
}

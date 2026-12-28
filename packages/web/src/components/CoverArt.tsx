import { useEffect, useState } from 'react';

interface CoverArtProps {
  src: string | null | undefined;
  alt: string;
  size?: 'sm' | 'lg' | 'sheet';
}

export function CoverArt({ src, alt, size = 'sm' }: CoverArtProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const cls = size === 'lg' ? 'cover-lg' : size === 'sheet' ? 'cover-sheet' : 'cover';
  const showImg = Boolean(src) && !failed;

  return (
    <div className={cls}>
      {showImg ? (
        <img
          src={src ?? ''}
          alt={alt}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      ) : (
        <svg viewBox="0 0 120 120" role="img" aria-label={alt || '默认封面'}>
          <path
            d="M52 78V42l26-6v30"
            stroke="#B87A56"
            strokeWidth="4.5"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="46" cy="78" r="8" fill="#B87A56" />
          <circle cx="72" cy="72" r="8" fill="#B87A56" />
        </svg>
      )}
    </div>
  );
}

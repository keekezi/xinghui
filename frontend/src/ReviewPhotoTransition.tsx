import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ImageReviewViewer, type ImageReviewViewerProps, type PhotoLoadState } from './ImageReviewViewer';
import './review-photo-transition.css';

type Photo = Omit<ImageReviewViewerProps, 'onPhotoLoad'> & { photoId: string };
type Props = Photo & {
  transitionTo?: string | null;
  onSettled?: (photoId: string, ready: boolean) => void;
};

export function ReviewPhotoTransition({ transitionTo, onSettled, ...photo }: Props) {
  const [frame, setFrame] = useState<{ photo: Photo; previous?: Photo; load: PhotoLoadState }>({
    photo, load: 'loading',
  });
  if (frame.photo.photoId !== photo.photoId) {
    setFrame({
      photo,
      previous: transitionTo === photo.photoId ? frame.previous || frame.photo : undefined,
      load: 'loading',
    });
  }

  const id = photo.photoId;
  const notify = useRef(onSettled);
  useLayoutEffect(() => { notify.current = onSettled; }, [onSettled]);
  const onPhotoLoad = useCallback((load: PhotoLoadState) => {
    setFrame(current => current.photo.photoId !== id || current.load === load ? current : {
      ...current,
      load,
      previous: load === 'error' ? undefined : current.previous,
    });
  }, [id]);

  useEffect(() => {
    notify.current?.(frame.photo.photoId, frame.load === 'ready' && !frame.previous);
  }, [frame.photo.photoId, frame.load, frame.previous]);

  const dissolving = !!frame.previous && frame.load === 'ready';
  return <div className="review-film" aria-busy={!!frame.previous}>
    {frame.previous && <div className="review-film-outgoing" key={frame.previous.photoId} aria-hidden="true" inert>
      <ImageReviewViewer {...frame.previous} />
    </div>}
    <div key={id}
      className={frame.previous ? dissolving ? 'review-film-incoming is-dissolving' : 'review-film-incoming is-loading' : 'review-film-current'}
      inert={!!frame.previous} aria-hidden={frame.previous ? true : undefined}
      onAnimationEnd={event => {
        if (event.target === event.currentTarget && event.animationName === 'reviewPhotoDissolve') {
          setFrame(current => current.photo.photoId === id ? { ...current, previous: undefined } : current);
        }
      }}>
      <ImageReviewViewer {...photo} onPhotoLoad={onPhotoLoad} />
    </div>
    {frame.previous && frame.load === 'loading' && <span className="review-film-loading" role="status">正在载入高清图片</span>}
  </div>;
}

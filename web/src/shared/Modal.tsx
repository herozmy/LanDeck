import { useEffect, useId, useRef, type ReactNode } from 'react';

export function Modal({ title, subtitle, leading, close, children, small = false, className = '', closeDisabled = false }: {
  title: string; subtitle?: string; leading?: ReactNode; close: () => void; children: ReactNode; small?: boolean; className?: string; closeDisabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={'modal ' + (small ? 'small-modal' : 'service-modal') + (className ? ' ' + className : '')}
    aria-labelledby={titleID} onCancel={e => { e.preventDefault(); if (!closeDisabled) close(); }}>
    <div className="modal-head">
      {leading}
      <div><h2 id={titleID}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
      <button type="button" className="close-btn" disabled={closeDisabled} onClick={close} aria-label="关闭">×</button>
    </div>
    {children}
  </dialog>;
}

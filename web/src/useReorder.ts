import { useCallback, useRef, useState, type DragEvent, type PointerEvent } from 'react';

interface DropTarget { id: string; after: boolean; axis: 'x' | 'y' }

export function useReorder<T extends HTMLElement>(ids: string[], enabled: boolean, reorder: (ids: string[]) => void, grid = false) {
  const container = useRef<T>(null);
  const origin = useRef('');
  const pointer = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const [target, setTarget] = useState<DropTarget>();
  const [picked, setPicked] = useState('');

  const resetDrag = useCallback(() => {
    origin.current = '';
    pointer.current = null;
    setTarget(undefined);
  }, []);

  const reset = useCallback(() => {
    resetDrag();
    setPicked('');
    suppressClick.current = false;
  }, [resetDrag]);

  function move(id: string, destination: string, after: boolean) {
    if (!enabled || !ids.includes(id) || id === destination) return;
    const next = ids.filter(item => item !== id);
    const index = next.indexOf(destination);
    if (index < 0) return;
    next.splice(index + Number(after), 0, id);
    if (next.some((item, i) => item !== ids[i])) reorder(next);
  }

  function targetAt(row: HTMLElement | null, x: number, y: number): DropTarget | undefined {
    if (!row || !container.current || row.parentElement !== container.current) return;
    const id = row.dataset.sortId;
    if (!id || !ids.includes(id) || id === origin.current) return;
    const rect = row.getBoundingClientRect();
    if (grid && container.current.clientWidth > rect.width + 1) {
      return { id, after: x > rect.left + rect.width / 2, axis: 'x' };
    }
    return { id, after: y > rect.top + rect.height / 2, axis: 'y' };
  }

  function pointerTarget(event: PointerEvent<HTMLButtonElement>) {
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-sort-id]');
    return targetAt(row ?? null, event.clientX, event.clientY);
  }

  function source(id: string) {
    return {
      draggable: enabled,
      onDragStart(event: DragEvent<HTMLElement>) {
        if (!enabled || pointer.current) { event.preventDefault(); return; }
        event.stopPropagation();
        origin.current = id;
        setPicked('');
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', id);
      },
      onDragEnd: resetDrag,
    };
  }

  function item(id: string) {
    return {
      'data-sort-id': id,
      'data-drop': target?.id === id ? (target.after ? 'after' : 'before') : undefined,
      'data-drop-axis': target?.id === id ? target.axis : undefined,
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!enabled || !origin.current || pointer.current) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setTarget(targetAt(event.currentTarget, event.clientX, event.clientY));
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setTarget(undefined);
      },
      onDrop(event: DragEvent<HTMLElement>) {
        if (!origin.current || pointer.current) return;
        event.preventDefault();
        const destination = targetAt(event.currentTarget, event.clientX, event.clientY);
        if (destination) move(origin.current, destination.id, destination.after);
        resetDrag();
      },
    };
  }

  function handle(id: string) {
    return {
      ...source(id),
      disabled: !enabled,
      'aria-pressed': picked === id,
      onClick() {
        if (suppressClick.current) { suppressClick.current = false; return; }
        if (picked && picked !== id) {
          move(picked, id, ids.indexOf(picked) < ids.indexOf(id));
          setPicked('');
        } else setPicked(picked ? '' : id);
      },
      onPointerDown(event: PointerEvent<HTMLButtonElement>) {
        suppressClick.current = false;
        if (!enabled || event.pointerType === 'mouse' || !event.isPrimary || pointer.current) return;
        pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
        origin.current = id;
        event.currentTarget.setPointerCapture(event.pointerId);
      },
      onPointerMove(event: PointerEvent<HTMLButtonElement>) {
        const drag = pointer.current;
        if (!drag || drag.id !== event.pointerId) return;
        if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
        drag.moved = true;
        setPicked('');
        setTarget(pointerTarget(event));
      },
      onPointerUp(event: PointerEvent<HTMLButtonElement>) {
        const drag = pointer.current;
        if (!drag || drag.id !== event.pointerId) return;
        if (drag.moved) {
          suppressClick.current = true;
          const destination = pointerTarget(event);
          if (destination) move(id, destination.id, destination.after);
        }
        resetDrag();
      },
      onPointerCancel: resetDrag,
      onLostPointerCapture: resetDrag,
    };
  }

  return { container, item, source, handle, picked, reset };
}

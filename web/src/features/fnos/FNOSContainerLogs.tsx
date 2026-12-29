import { Fragment, useEffect, useRef, useState } from 'react';
import { api, message, type FNOSContainer, type FNOSLogSnapshot } from '../../shared/api';
import { Modal } from '../../shared/Modal';

export function FNOSContainerLogs({ path, container, close }: {
  path: string; container: FNOSContainer; close: () => void;
}) {
  const [tail, setTail] = useState(200);
  const [refresh, setRefresh] = useState(0);
  const [snapshot, setSnapshot] = useState<FNOSLogSnapshot>();
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [feedback, setFeedback] = useState('');
  const output = useRef<HTMLPreElement>(null);
  const url = path + '/containers/' + encodeURIComponent(container.id) + '/logs?tail=' + tail;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setSnapshot(undefined);
    setError('');
    setFeedback('');
    api<FNOSLogSnapshot>(url, 'GET', undefined, signal).then(data => {
      if (!signal.aborted) setSnapshot(data);
    }).catch(e => { if (!signal.aborted) setError(message(e)); });
    return () => controller.abort();
  }, [url, refresh]);

  const query = filter.trim().toLowerCase();
  const matches = query ? snapshot?.logs.split('\n').filter(line => line.toLowerCase().includes(query)) : undefined;
  const text = matches ? matches.join('\n') : snapshot?.logs;
  useEffect(() => {
    if (output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [snapshot, query]);

  async function copy() {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const selection = window.getSelection();
      if (!selection || !output.current) return;
      selection.selectAllChildren(output.current);
      try {
        if (!document.execCommand('copy')) throw new Error();
        selection.removeAllRanges();
      } catch {
        setFeedback('请手动复制已选中的日志');
        return;
      }
    }
    setFeedback('已复制 ' + (matches?.length ?? snapshot?.lines) + ' 行');
  }

  const reload = () => setRefresh(value => value + 1);
  return <Modal title="容器日志" subtitle={container.name} className="fnos-logs" close={close}>
    <div className="modal-body">
      <div className="fnos-log-tools">
        <select aria-label="日志行数" value={tail} onChange={e => setTail(Number(e.target.value))}>
          {[100, 200, 500, 1000].map(n => <option key={n} value={n}>{n} 行</option>)}
        </select>
        <button className="btn" disabled={!snapshot && !error} onClick={reload}>刷新</button>
        <button className="btn" disabled={!text} onClick={() => void copy()}>复制日志</button>
        <input type="search" aria-label="过滤日志" placeholder="按关键词筛选日志" value={filter}
          onChange={e => { setFilter(e.target.value); setFeedback(''); }} />
      </div>
      {error ? <div className="status-note warning" role="alert">读取失败，{error} <button className="btn" onClick={reload}>重试</button></div>
        : !snapshot ? <p role="status">正在读取容器日志…</p>
        : <>
          <div className="fnos-log-info" role="status">
            <span>{matches && '命中 ' + matches.length + ' 行 · '}共 {snapshot.lines} 行{snapshot.truncated && ' · 日志已截断'}</span>
            <span>{feedback || '读取于 ' + new Date(snapshot.fetched_at).toLocaleTimeString('zh-CN')}</span>
          </div>
          {!text ? <p className="empty compact">{snapshot.logs ? '没有匹配的日志' : '暂无日志'}</p>
            : <pre className="mono" ref={output} tabIndex={0} aria-label="日志内容">{matches ? matches.map((line, i) => {
              const start = line.toLowerCase().indexOf(query);
              const end = start + query.length;
              return <Fragment key={i}>{i > 0 && '\n'}{line.slice(0, start)}<mark>{line.slice(start, end)}</mark>{line.slice(end)}</Fragment>;
            }) : text}</pre>}
        </>}
    </div>
  </Modal>;
}

import { useEffect, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

export function LinuxTerminal({ path }: { path: string }) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal>(null);
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState('未连接');

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let socket: WebSocket | undefined;
    let observer: ResizeObserver | undefined;
    function disconnected(reason: string) {
      if (disposed) return;
      setStatus(reason);
      setActive(false);
    }
    async function connect() {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      if (disposed || !host.current) return;
      const term = new Terminal({ cursorBlink: true, fontSize: 14, fontFamily: 'Menlo, Consolas, monospace',
        theme: { background: '#0c1017', foreground: '#e5ecf6' } });
      terminal.current = term;
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host.current);
      fit.fit();
      const url = new URL(path + '/terminal', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = socket = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      function resize() {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
      observer = new ResizeObserver(() => { if (!disposed) fit.fit(); });
      observer.observe(host.current);
      term.onResize(resize);
      const encoder = new TextEncoder();
      term.onData(data => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const bytes = encoder.encode(data);
        for (let i = 0; i < bytes.length; i += 32768) ws.send(bytes.subarray(i, i + 32768));
      });
      ws.onopen = () => { if (!disposed) { setStatus('已连接'); resize(); term.focus(); } };
      ws.onmessage = event => { if (!disposed) term.write(typeof event.data === 'string' ? event.data : new Uint8Array(event.data)); };
      ws.onclose = event => disconnected(event.code === 1000 ? '已断开' : '终端连接中断，请检查 SSH 设置后重试');
      ws.onerror = () => disconnected('终端连接失败，请检查 SSH 设置与 WebSocket 支持');
    }
    void connect().catch(() => disconnected('无法启动终端，请刷新后重试'));
    return () => {
      disposed = true;
      observer?.disconnect();
      socket?.close(1000);
      terminal.current?.dispose();
      terminal.current = null;
    };
  }, [active, path]);

  return <section className="linux-terminal">
    <div className="toolbar">
      <span className="note-right" role="status">{status}</span>
      <div className="actions">
        <button className="btn" disabled={!active} onClick={() => { terminal.current?.clear(); terminal.current?.focus(); }}>清屏</button>
        <button className={'btn ' + (active ? 'danger' : 'primary')} onClick={() => {
          setStatus(active ? '已断开' : '正在连接…'); setActive(!active);
        }}>{active ? '断开连接' : '连接终端'}</button>
      </div>
    </div>
    {active && <div className="linux-console"><div ref={host} aria-label="SSH 终端" /></div>}
    <p className="page-sub">终端使用已保存的 SSH 账号。核心锁仅保护面板操作，无法限制 Shell 命令。切换标签页将断开会话。</p>
  </section>;
}

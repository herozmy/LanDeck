import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

const shortcuts = [
  ['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl', ''], ['Ctrl+C', '\x03'],
  ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'],
] as const;
const encoder = new TextEncoder();

function sendInput(ws: WebSocket, data: string) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  const bytes = encoder.encode(data);
  for (let i = 0; i < bytes.length; i += 32768) ws.send(bytes.subarray(i, i + 32768));
  return true;
}

function controlCode(key: string) {
  return /^[a-z]$/i.test(key) ? String.fromCharCode(key.toUpperCase().charCodeAt(0) - 64) : undefined;
}

export function LinuxTerminal({ path }: { path: string }) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal>(null);
  const input = useRef<HTMLInputElement>(null);
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState('未连接');
  const [connection, setConnection] = useState<WebSocket>();
  const [ctrl, setCtrl] = useState(false);
  const [command, setCommand] = useState('');
  const [pasteError, setPasteError] = useState(false);

  function focusTerminal() {
    terminal.current?.focus();
    host.current?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')?.focus({ preventScroll: true });
  }
  function disconnect(reason: string) {
    setStatus(reason);
    setActive(false);
    setConnection(undefined);
    setCtrl(false);
    setCommand('');
    setPasteError(false);
  }
  const onData = useEffectEvent((ws: WebSocket, data: string) => {
    if (ctrl) {
      setCtrl(false);
      data = controlCode(data) ?? data;
    }
    sendInput(ws, data);
  });

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let socket: WebSocket | undefined;
    let observer: ResizeObserver | undefined;
    const viewport = window.visualViewport;
    let fit: FitAddon;
    function viewportChanged() {
      const term = terminal.current;
      if (disposed || !term || !host.current || !viewport) return;
      host.current.style.setProperty('--terminal-viewport', viewport.height + 'px');
      fit.fit();
      term.scrollToBottom();
      if (viewport.scale === 1 && (host.current.contains(document.activeElement) || document.activeElement === input.current)) {
        const bottom = (input.current ?? host.current).getBoundingClientRect().bottom + 8;
        const hidden = bottom - viewport.offsetTop - viewport.height;
        if (hidden > 0) window.scrollBy(0, hidden);
      }
    }
    function disconnected(reason: string) {
      if (!disposed) disconnect(reason);
    }
    async function connect() {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      if (disposed || !host.current) return;
      const term = new Terminal({ cursorBlink: true, fontSize: 14, fontFamily: 'Menlo, Consolas, monospace',
        theme: { background: '#0c1017', foreground: '#e5ecf6' } });
      terminal.current = term;
      fit = new FitAddon();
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
      viewport?.addEventListener('resize', viewportChanged);
      term.onResize(resize);
      term.onData(data => { if (!disposed) onData(ws, data); });
      ws.onopen = () => {
        if (disposed) return;
        setConnection(ws); setStatus('已连接'); resize(); focusTerminal();
      };
      ws.onmessage = event => { if (!disposed) term.write(typeof event.data === 'string' ? event.data : new Uint8Array(event.data)); };
      ws.onclose = event => disconnected(event.code === 1000 ? '已断开' : '终端连接中断，请检查 SSH 设置后重试');
      ws.onerror = () => disconnected('终端连接失败，请检查 SSH 设置与 WebSocket 支持');
    }
    void connect().catch(() => disconnected('无法启动终端，请刷新后重试'));
    return () => {
      disposed = true;
      viewport?.removeEventListener('resize', viewportChanged);
      observer?.disconnect();
      socket?.close(1000);
      terminal.current?.dispose();
      terminal.current = null;
    };
  }, [active, path]);

  async function paste() {
    const term = terminal.current;
    setPasteError(false);
    setCtrl(false);
    try {
      const text = await navigator.clipboard.readText();
      if (term && term === terminal.current) term.paste(text);
    } catch {
      if (term === terminal.current) setPasteError(true);
    }
  }
  function sendCommand() {
    if (connection && sendInput(connection, command + '\r')) {
      setCtrl(false);
      setCommand('');
      input.current?.focus({ preventScroll: true });
    }
  }

  return <section className="linux-terminal">
    <div className="toolbar">
      <span className="note-right" role="status">{status}</span>
      <div className="actions">
        <button className="btn" disabled={!connection} onClick={() => { terminal.current?.clear(); focusTerminal(); }}>清屏</button>
        <button className={'btn ' + (active ? 'danger' : 'primary')} onClick={() => {
          if (active) disconnect('已断开');
          else { setStatus('正在连接…'); setActive(true); }
        }}>{active ? '断开连接' : '连接终端'}</button>
      </div>
    </div>
    {active && <div className="linux-console" onClick={focusTerminal}><div ref={host} aria-label="SSH 终端" /></div>}
    {connection && <>
      <div className="linux-keys" role="group" aria-label="终端快捷键" onMouseDown={e => e.preventDefault()}>
        {shortcuts.map(([label, data]) => <button type="button" key={label} className="btn"
          aria-pressed={label === 'Ctrl' ? ctrl : undefined} onClick={() => {
            if (label === 'Ctrl') setCtrl(!ctrl);
            else { setCtrl(false); sendInput(connection, data); }
            if (document.activeElement !== input.current) focusTerminal();
          }}>{label}</button>)}
        <button type="button" className="btn" onClick={() => void paste()}>粘贴</button>
      </div>
      {pasteError && <p className="page-sub" role="status">无法读取剪贴板，请在下方输入框中粘贴。</p>}
      <form className="linux-command" onSubmit={e => { e.preventDefault(); sendCommand(); }}>
        <input ref={input} type="text" enterKeyHint="send" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
          aria-label="终端命令" placeholder="手机端可在此输入命令后发送…" value={command}
          onChange={e => {
            setPasteError(false);
            const value = e.target.value;
            if (ctrl) {
              setCtrl(false);
              const event = e.nativeEvent as InputEvent;
              const key = event.data ?? (value.startsWith(command) ? value.slice(command.length) : '');
              const code = !event.isComposing && controlCode(key);
              if (code && sendInput(connection, code)) return;
            }
            setCommand(value);
          }}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault(); sendCommand();
          }} />
        <button className="btn primary" type="submit">发送</button>
        <button className="btn" type="button" onMouseDown={e => e.preventDefault()}
          onClick={() => { setCtrl(false); sendInput(connection, '\r'); }}>回车</button>
      </form>
    </>}
    <p className="page-sub">终端使用已保存的 SSH 账号。核心锁仅保护面板操作，无法限制 Shell 命令。切换标签页将断开会话。</p>
  </section>;
}

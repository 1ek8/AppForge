import { useState, useEffect, useRef, useCallback } from 'react';
import { WebContainer } from '@webcontainer/api';
import { fileListToWebContainerFS, getWebContainer, resetWebContainer } from '../lib/webcontainer';

export type WebContainerStatus =
  | 'idle'
  | 'booting'
  | 'mounting'
  | 'installing'
  | 'starting'
  | 'ready'
  | 'error';

export interface WebContainerEvent {
  id: number;
  label: string;
  status: 'running' | 'done' | 'error';
  error?: string;
}

export interface UseWebContainerReturn {
  instance: WebContainer | null;
  serverUrl: string | null;
  status: WebContainerStatus;
  events: WebContainerEvent[];
  mountFiles: (files: Array<{ filePath: string; content: string }>) => Promise<void>;
  startDevServer: () => Promise<void>;
  writeFile: (filePath: string, content: string) => Promise<void>;
  reset: () => Promise<void>;
}

// Written after a successful install. It lives inside node_modules, so a
// fresh container (or a deleted node_modules) naturally invalidates it.
const INSTALL_MARKER = 'node_modules/.appforge-install';

export function useWebContainer(): UseWebContainerReturn {
  const [instance, setInstance] = useState<WebContainer | null>(null);
  const [status, setStatus] = useState<WebContainerStatus>('idle');
  const [serverUrl, setServerUrl] = useState<string | null>(null);
  const [events, setEvents] = useState<WebContainerEvent[]>([]);
  const serverReadyRegistered = useRef(false);
  const eventIdRef = useRef(0);

  const pushEvent = useCallback((label: string, eventStatus: WebContainerEvent['status'], error?: string) => {
    const id = ++eventIdRef.current;
    setEvents((prev) => [...prev, { id, label, status: eventStatus, error }]);
  }, []);

  useEffect(() => {
    const bootStartedAt = performance.now();
    setStatus('booting');
    let mounted = true;

    getWebContainer().then(container => {
      if(!mounted) return;
      console.info(`[perf] container booted in ${Math.round(performance.now() - bootStartedAt)}ms`);
      setInstance(container);
      setStatus('idle');
      console.log('Webcontainer booted successfully')
    }).catch(err => {
      console.error('Webcontainer couldnt be booted correctly');
      if(mounted) {
        setStatus('error');
        pushEvent('Booting WebContainer', 'error', 'WebContainer failed to boot. Check the browser console for details.');
      }
    });

    return () => {
      mounted = false;
    };
  }, [pushEvent]);

  const mountFiles = useCallback(
    async (files: Array<{ filePath: string, content: string }>) => {
      if(!instance){
        console.warn('Webcontainer mountFiles called but instance isnt set yet');
        return;
      }
      setStatus('mounting');
      const fsTree = fileListToWebContainerFS(files);
      await instance.mount(fsTree);
      console.log('Webcontainer files mounted');
      setStatus('idle');
    },
    [instance]
  );

  const startDevServer = useCallback( async () => {
    if(!instance){
      console.warn('Webcontainer startDevServer called but instance hasnt been set yet');
      return;
    }

    const readText = async (path: string): Promise<string | null> => {
      try {
        const data = await instance.fs.readFile(path, 'utf-8');
        return typeof data === 'string' ? data : new TextDecoder().decode(data);
      } catch {
        return null;
      }
    };

    try{
      const startedAt = Date.now();
      setStatus('installing');

      // Re-installing the same dependency tree is pure latency. Compare the
      // mounted package.json with the marker written after the last successful
      // install and skip npm entirely when nothing changed.
      const packageJson = await readText('package.json');
      const installMarker = packageJson ? await readText(INSTALL_MARKER) : null;
      const depsReady = Boolean(packageJson) && installMarker === packageJson;

      if(depsReady){
        console.log('Dependencies already installed, skipping npm install');
        pushEvent('npm install', 'done');
      } else {
        pushEvent('npm install', 'running');
        console.log('Before running npm install');
        const installProc = await instance.spawn('npm', [
          'install',
          '--no-audit',
          '--no-fund',
          '--prefer-offline',
          '--loglevel=error',
        ]);

        installProc.output.pipeTo(
          new WritableStream({
            write(data) {
              console.log('[npm install', data);
            }
          })
        );

        const installCode = await installProc.exit;
        pushEvent('npm install', 'done');
        if(installCode !== 0){
          console.error('Webcontainers npm install exited with non-zero code: ', installCode);
          setStatus('error');
          pushEvent('npm install', 'error', `npm install exited with code ${installCode}`);
          return;
        }
        if(packageJson){
          await instance.fs.writeFile(INSTALL_MARKER, packageJson).catch(() => {});
        }
        console.log('npm install executed');
      }

      console.info(
        `[perf] dependencies ${depsReady ? 'cached' : 'installed'} in ${Date.now() - startedAt}ms`
      );

      setStatus('starting');
      pushEvent('npm run dev', 'running');
      console.log('Starting dev server');

      // Register before spawning: Vite can emit server-ready very quickly.
      if(!serverReadyRegistered.current){
        serverReadyRegistered.current = true;

        instance.on('server-ready', (_port, url) => {
          console.log('Webcontianer server ready at url: ', url);
          console.info(`[perf] dev server ready in ${Date.now() - startedAt}ms`);
          setServerUrl(url);
          setStatus('ready');
          pushEvent('npm run dev', 'done');
        });
      }

      const devProc = await instance.spawn('npm', ['run', 'dev']);

      devProc.output.pipeTo(
        new WritableStream({
          write(data) {
            console.log('npm run dev:', data);
          }
        })
      );
    } catch(err) {
      console.error('Webcontainer startDevserver error: ', err);
      setStatus('error');
      pushEvent('npm run dev', 'error', 'Failed to start the dev server');
    }
  }, [instance, pushEvent]);

  const writeFile = useCallback(
    async (filePath: string, content: string) => {
      if(!instance){
        console.warn('Webcontainer tried to write a file but instance hasnt been set yet');
        return;
      }
      try {
        const parts = filePath.split('/');
        if(parts.length > 1){
          const dir = parts.slice(0, -1).join('/');
          await instance.fs.mkdir(dir, { recursive: true}).catch(() => {});
        }
        await instance.fs.writeFile(filePath, content);
      } catch (error) {
        console.error(`Webcontainer writeFile failed for ${filePath}: `, error);
      }
    },
    [instance]
  );

  const reset = useCallback(async () => {
    await resetWebContainer();
    setInstance(null);
    setServerUrl(null);
    setEvents([]);
    setStatus('booting');
    eventIdRef.current = 0;
    serverReadyRegistered.current = false;

    try {
      const container = await getWebContainer();
      setInstance(container);
      setStatus('idle');
    } catch (err) {
      console.error('Webcontainer re-boot failed:', err);
      setStatus('error');
      pushEvent('Booting WebContainer', 'error', 'WebContainer failed to reboot. Try reloading the page.');
    }
  }, [pushEvent]);

  return { instance, serverUrl, status, events, mountFiles, startDevServer, writeFile, reset };
}
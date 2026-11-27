import { Code, Eye, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { lazy, Suspense, useState } from "react";
import { cn } from "@/lib/utils";
import { WebContainerStatus } from "@/hooks/useWebContainer";

// Monaco is a large editor that @monaco-editor/react fetches from a CDN on
// mount. Loading it during boot/install competes with WebContainer and the
// API stream, so keep it out of the critical path until the user asks for it.
const Editor = lazy(() => import("@monaco-editor/react"));

interface PreviewPaneProps {
  selectedFile: string | null;
  fileContent: string | null;
  serverUrl: string | null;
  webContainerStatus: WebContainerStatus;
  onEditFile?: (filePath: string, content: string) => void;
}

const STATUS_MESSAGES: Partial<Record<WebContainerStatus, string>> = {
  idle: 'Waiting for files...',
  booting: 'Booting WebContainer...',
  mounting: 'Mounting project files...',
  installing: 'Installing dependencies (npm install)...',
  starting: 'Starting dev server (npm run dev)...',
  error: 'Something went wrong — check the browser console for details.',
};

const getLanguage = (filename: string | null): string => {
  if (!filename) return 'plaintext';
  if (filename.endsWith('.tsx') || filename.endsWith('.jsx')) return 'typescript';
  if (filename.endsWith('.ts')) return 'typescript';
  if (filename.endsWith('.js')) return 'javascript';
  if (filename.endsWith('.json')) return 'json';
  if (filename.endsWith('.css')) return 'css';
  if (filename.endsWith('.html')) return 'html';
  return 'plaintext';
};

const PreviewPane = ({ selectedFile, fileContent, serverUrl, webContainerStatus, onEditFile }: PreviewPaneProps) => {
  const [activeTab, setActiveTab] = useState<"preview" | "code">("preview");

  const handleEditorChange = (value: string | undefined) => {
    if (onEditFile && selectedFile) {
      onEditFile(selectedFile, value ?? "");
    }
  };

return (
    <div className="h-full flex flex-col bg-card">
      {/* Header with tabs */}
      <div className="p-3 border-b border-border flex items-center justify-between shrink-0">
        <div className="flex items-center gap-1 bg-muted/30 p-1 rounded-lg">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setActiveTab("code")}
            className={cn(
              "gap-2 h-8",
              activeTab === "code" && "bg-card shadow-sm"
            )}
          >
            <Code className="w-4 h-4" />
            Code
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setActiveTab("preview")}
            className={cn(
              "gap-2 h-8",
              activeTab === "preview" && "bg-card shadow-sm"
            )}
          >
            <Eye className="w-4 h-4" />
            Preview
          </Button>
        </div>

        {selectedFile && activeTab === "code" && (
          <div className="text-sm text-muted-foreground font-mono">
            {selectedFile}
          </div>
        )}
      </div>

      {/* Content area: Monaco editor or live preview */}
      <div className="flex-1 overflow-hidden">
        {activeTab === "code" ? (
          selectedFile ? (
            <Suspense
              fallback={
                <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
                  Loading editor…
                </div>
              }
            >
              <Editor
                height="100%"
                language={getLanguage(selectedFile)}
                value={fileContent ?? ""}
                onChange={handleEditorChange}
                theme="vs-dark"
                options={
                  {
                    readOnly: false,
                    minimap: { enabled: false },
                    fontSize: 14,
                    lineNumbers: 'on',
                    scrollBeyondLastLine: false,
                    automaticLayout: true,
                    wordWrap: 'on'
                  }
                }
              />
            </Suspense>
          ) : (
            <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
              Select a file to view and edit its contents.
            </div>
          )
          ) : webContainerStatus === 'ready' && serverUrl ? (
            <iframe
              src={serverUrl}
              className="w-full h-full border-0"
              title="App Preview"
            />
          ) : (
            <div className="h-full flex flex-col items-center justify-center gap-4 text-muted-foreground">
              {webContainerStatus === 'error' ? (
                <p className="text-destructive text-sm px-6 text-center">
                  {STATUS_MESSAGES.error}
                </p>
              ) : (
              <>
                <Loader2 className="w-7 h-7 animate-spin text-primary" />
                <p className="text-sm">{STATUS_MESSAGES[webContainerStatus] ?? 'Loading...'}</p>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default PreviewPane;

import { describe, expect, it } from "vitest";
import { StreamParser } from "@/utils/streamParser";
import type { CompletedAction } from "@/utils/streamParser";

const artifact = [
  '<boltArtifact id="demo" title="Demo">',
  '<boltAction type="file" filePath="src/App.tsx">const value = 1;\n</boltAction>',
  '<boltAction type="file" filePath="src/index.css">body { color: green; }\n</boltAction>',
  '<boltAction type="shell">npm install && npm run dev</boltAction>',
  "</boltArtifact>",
].join("");

function parseInChunks(size: number) {
  const parser = new StreamParser();
  let result = parser.parseChunk("");
  const completedActions: CompletedAction[] = [];
  for (let i = 0; i < artifact.length; i += size) {
    result = parser.parseChunk(artifact.slice(i, i + size));
    completedActions.push(...result.completedActions);
  }
  return { ...result, completedActions };
}

describe("StreamParser", () => {
  it("parses the whole artifact in one chunk", () => {
    const result = parseInChunks(artifact.length);
    expect(result.isComplete).toBe(true);
    expect(result.files.map((f) => f.filePath)).toEqual(["src/App.tsx", "src/index.css"]);
    expect(result.completedActions).toHaveLength(3);
  });

  it("parses the same artifact when every tag and file is split", () => {
    for (const size of [1, 2, 3, 7, 13, 31, 64, 127]) {
      const result = parseInChunks(size);
      expect(result.isComplete, `chunk size ${size}`).toBe(true);
      expect(result.files.map((f) => f.filePath)).toEqual(["src/App.tsx", "src/index.css"]);
      expect(result.files[0].content).toBe("const value = 1;");
      expect(result.files[1].content).toBe("body { color: green; }");
      expect(result.completedActions.filter((a) => a.type === "file")).toHaveLength(2);
      expect(result.completedActions.find((a) => a.type === "shell")?.command).toBe(
        "npm install && npm run dev"
      );
    }
  });

  it("reports the in-progress action before its closing tag arrives", () => {
    const parser = new StreamParser();
    const open = artifact.slice(0, artifact.indexOf("const value"));
    const result = parser.parseChunk(open);
    expect(result.isComplete).toBe(false);
    expect(result.openAction).toEqual({ type: "file", filePath: "src/App.tsx" });
    expect(result.files).toHaveLength(0);
  });

  it("does not emit duplicates when chunks are re-scanned", () => {
    const parser = new StreamParser();
    const result = parseInChunks(16);
    expect(result.files).toHaveLength(2);
    expect(result.steps).toHaveLength(3);
    expect(new Set(result.steps.map((s) => s.id)).size).toBe(3);
  });
});

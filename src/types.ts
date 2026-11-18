export interface Policy {
  namedReexports: boolean;
}

export interface SourceEvidence {
  sha256: string;
  byteStart: number;
  byteEnd: number;
}

export type Edge = {
  file: string;
  specifier: string;
  evidence: SourceEvidence;
} & (
  | { kind: "import" | "named-reexport"; imported: string; exported: string | null }
  | { kind: "dynamic-import"; imported: null; exported: null }
);

export interface ObservedLink {
  kind: Edge["kind"];
  file: string;
  specifier: string | null;
  imported: string | null;
  exported: string | null;
  evidence: SourceEvidence;
}

export interface EvidenceFacts {
  provider: string;
  sourceEvidenceId: string;
  links: ObservedLink[];
}

export interface Analysis {
  provider: string;
  sourceEvidenceId?: string;
  edges: Edge[];
  unknowns?: { file: string; reason: string; evidence: SourceEvidence }[];
}

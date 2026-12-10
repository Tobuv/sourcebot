'use client';

import { DownloadIcon, FileChartColumnIcon, FileJsonIcon, FileSpreadsheetIcon, FileTextIcon } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import type { ArtifactInfo } from "@/features/deepSearch/artifacts/types";
import { useArtifactPath } from "./artifactLinks";

const ArtifactIcon = ({ mimeType }: { mimeType: string }) => {
    const className = "h-4 w-4 flex-shrink-0 text-muted-foreground";
    if (mimeType === 'image/svg+xml') return <FileChartColumnIcon className={className} />;
    if (mimeType === 'application/json') return <FileJsonIcon className={className} />;
    if (mimeType === 'text/csv' || mimeType === 'text/tab-separated-values') return <FileSpreadsheetIcon className={className} />;
    return <FileTextIcon className={className} />;
};

/**
 * Files exported by analyses, with a preview of SVG charts. The preview uses
 * <img>, so scripts in an SVG never run.
 */
export const ArtifactList = ({ artifacts, preview = true }: { artifacts: ArtifactInfo[], preview?: boolean }) => {
    const t = useTranslations('deepSearch');
    const format = useFormatter();
    const getPath = useArtifactPath();
    if (artifacts.length === 0) {
        return null;
    }
    return (
        <div className="flex flex-col gap-2">
            <div className="flex flex-col rounded-md border divide-y">
                {artifacts.map((artifact) => (
                    <div key={artifact.id} className="flex flex-col gap-2 px-3 py-2 text-sm min-w-0">
                        <div className="flex flex-row items-center gap-2 min-w-0">
                            <ArtifactIcon mimeType={artifact.mimeType} />
                            <a
                                href={getPath(artifact.id)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="truncate hover:underline"
                                title={artifact.name}
                            >
                                {artifact.name}
                            </a>
                            <span className="text-xs text-muted-foreground flex-shrink-0">
                                {format.number(artifact.size / 1024, { maximumFractionDigits: 1 })} KB
                            </span>
                            <a
                                href={getPath(artifact.id, { download: true })}
                                className="ml-auto flex-shrink-0 text-muted-foreground hover:text-foreground"
                                aria-label={t('downloadArtifact', { name: artifact.name })}
                                title={t('downloadArtifact', { name: artifact.name })}
                            >
                                <DownloadIcon className="h-4 w-4" />
                            </a>
                        </div>
                        {preview && artifact.mimeType === 'image/svg+xml' && (
                            // eslint-disable-next-line @next/next/no-img-element -- served by our API; next/image cannot optimize SVGs
                            <img
                                src={getPath(artifact.id)}
                                alt={artifact.name}
                                className="max-h-96 w-auto max-w-full self-start rounded border bg-white"
                            />
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
};

/** The files exported while answering a question, shown below the answer. */
export const ArtifactsPanel = ({ artifacts }: { artifacts: ArtifactInfo[] }) => {
    const t = useTranslations('deepSearch');
    if (artifacts.length === 0) {
        return null;
    }
    return (
        <div className="flex flex-col gap-2 mt-4">
            <h4 className="text-sm font-medium">{t('exportedFiles', { count: artifacts.length })}</h4>
            <ArtifactList artifacts={artifacts} />
        </div>
    );
};

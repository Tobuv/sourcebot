'use client';

import { useMemo } from "react";
import { FileReference } from "./types";
import { FILE_REFERENCE_REGEX } from "./constants";
import { createFileReference } from "./utils";
import { TextUIPart } from "ai";

/** File references (`@file:{...}`) in an answer, in order of appearance. */
export const extractFileReferences = (content: string): FileReference[] => {
    const references: FileReference[] = [];

    FILE_REFERENCE_REGEX.lastIndex = 0;

    let match;
    while ((match = FILE_REFERENCE_REGEX.exec(content ?? '')) !== null && match !== null) {
        const [_, repo, fileName, startLine, endLine] = match;

        const fileReference = createFileReference({
            repo: repo,
            path: fileName,
            startLine,
            endLine,
        });

        references.push(fileReference);
    }

    return references;
};

export const useExtractReferences = (part?: TextUIPart) => {
    return useMemo(() => part ? extractFileReferences(part.text) : [], [part]);
};

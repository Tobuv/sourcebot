'use client';

import { useEffect, useRef, useState } from "react";
import type { QuestionSnapshot } from "../types";
import { getQuestionStreamUrl } from "../client";
import { TERMINAL_QUESTION_STATES } from "../constants";

const TERMINAL_STATES: ReadonlyArray<QuestionSnapshot['state']> = TERMINAL_QUESTION_STATES;

/** Whether a question has not finished yet (queued, researching or paused). */
export const isActiveQuestionState = (state: QuestionSnapshot['state']) => !TERMINAL_STATES.includes(state);

/**
 * Subscribes to the progress of a question that is being researched. The
 * server sends full snapshots, so reconnecting (done automatically by
 * EventSource) never loses progress. The subscription is closed once the
 * question reaches a terminal state, after which `onFinished` is called.
 */
export const useQuestionSnapshot = ({
    conversationId,
    questionId,
    shareToken,
    onFinished,
    onDenied,
}: {
    conversationId: string;
    /** The question to follow. Pass undefined when nothing is being researched. */
    questionId?: string;
    /** Set when the conversation is viewed through a share link. */
    shareToken?: string;
    onFinished?: (snapshot: QuestionSnapshot) => void;
    /** Called when the server stops the stream because the viewer lost access. */
    onDenied?: () => void;
}) => {
    const [snapshot, setSnapshot] = useState<QuestionSnapshot | undefined>(undefined);
    const onFinishedRef = useRef(onFinished);
    const onDeniedRef = useRef(onDenied);
    useEffect(() => {
        onFinishedRef.current = onFinished;
        onDeniedRef.current = onDenied;
    }, [onFinished, onDenied]);

    useEffect(() => {
        if (!questionId) {
            return;
        }

        const source = new EventSource(getQuestionStreamUrl(conversationId, questionId, shareToken));
        source.addEventListener('snapshot', (event) => {
            let next: QuestionSnapshot;
            try {
                next = JSON.parse((event as MessageEvent<string>).data) as QuestionSnapshot;
            } catch {
                return;
            }
            setSnapshot((previous) =>
                previous && previous.questionId === next.questionId && previous.version > next.version ? previous : next);
            if (!isActiveQuestionState(next.state)) {
                source.close();
                onFinishedRef.current?.(next);
            }
        });

        source.addEventListener('denied', () => {
            source.close();
            onDeniedRef.current?.();
        });

        return () => {
            source.close();
        };
    }, [conversationId, questionId, shareToken]);

    return snapshot && snapshot.questionId === questionId ? snapshot : undefined;
};

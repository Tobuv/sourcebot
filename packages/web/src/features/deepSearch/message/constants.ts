export const FILE_REFERENCE_PREFIX = '@file:';
export const FILE_REFERENCE_REGEX = new RegExp(
    // @file:{repoName::fileName:startLine-endLine}, or @file:{repoName@revision::fileName:startLine-endLine}
    // on another branch, tag or commit (the first group is then `repoName@revision`, see parseReferenceRepo).
    // The repository name can contain a single colon: the port of a self-hosted code host.
    `${FILE_REFERENCE_PREFIX}\\{((?:[^:}]|:(?!:))+)::([^:}]+)(?::(\\d+)(?:-(\\d+))?)?\\}`, 
    'g'
);

export const ANSWER_TAG = '<!--answer-->';

export const SELECTED_SEARCH_SCOPES_LOCAL_STORAGE_KEY = 'selectedSearchScopes';
export const SET_CHAT_STATE_SESSION_STORAGE_KEY = 'setChatState';

import { describe, expect, test } from "vitest";
import type { SearchScope } from "@/features/deepSearch/message/types";
import { filterSearchScopes, toggleSearchScopes } from "./searchScopeFilter";

const repo = (value: string): SearchScope => ({ type: 'repo', value, name: value.split('/').slice(1).join('/'), codeHostType: 'gitlab' });
const set: SearchScope = { type: 'reposet', value: 'payments', name: 'payments', repoCount: 2 };

const api = repo('git.corp:8443/pay/payment-api');
const apiTest = repo('git.corp:8443/pay/payment-api-test');
const web = repo('git.corp:8443/pay/payment-web');
const billing = repo('git.corp:8443/fin/billing');
const all = [set, api, apiTest, web, billing];

const filter = (query: string) => filterSearchScopes(all, query).items;

describe('filterSearchScopes', () => {
    test('returns everything without a query', () => {
        expect(filter('  ')).toEqual(all);
        expect(filter(' , ')).toEqual(all);
    });

    test('requires every word, in any order and case', () => {
        expect(filter('API pay')).toEqual([api, apiTest]);
    });

    test('excludes words with a leading dash', () => {
        expect(filter('payment-api -test')).toEqual([api]);
        expect(filter('-pay')).toEqual([billing]);
        // Still typing the word to exclude.
        expect(filter('payment-api -')).toEqual([api, apiTest]);
    });

    test('matches any of the alternatives', () => {
        expect(filter('web, billing')).toEqual([web, billing]);
        expect(filter('web，billing')).toEqual([web, billing]);
        expect(filter('payment-, billing, -test')).toEqual([api, web, billing]);
    });

    test('accepts a pasted list of names and clone URLs', () => {
        const result = filterSearchScopes(all, [
            'pay/payment-api',
            'https://git.corp:8443/pay/payment-web.git',
            'pay/unknown',
            '',
        ].join('\n'));
        // The exact name does not also select payment-api-test.
        expect(result.items).toEqual([api, web]);
        expect(result.unmatched).toEqual(['pay/unknown']);
    });

    test('accepts clone URLs, also when the SSH address has no port', () => {
        expect(filter('git@git.corp:pay/payment-api.git')).toEqual([api]);
        expect(filter('ssh://git@git.corp:2222/fin/billing.git')).toEqual([billing]);
        expect(filter('https://git.corp:8443/pay/payment-api/')).toEqual([api]);
        expect(filter('https://git.corp:8443/pay/other.git')).toEqual([]);
    });

    test('does not report a single term without results', () => {
        expect(filterSearchScopes(all, 'nope')).toEqual({ items: [], unmatched: [] });
    });
});

describe('toggleSearchScopes', () => {
    test('adds the missing items and keeps the rest of the selection', () => {
        expect(toggleSearchScopes([billing, api], [api, web])).toEqual([billing, api, web]);
    });

    test('removes the items when all of them are selected', () => {
        expect(toggleSearchScopes([billing, api, web], [api, web])).toEqual([billing]);
    });
});

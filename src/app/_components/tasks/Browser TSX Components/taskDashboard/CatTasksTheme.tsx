'use client';

import {createContext, useContext} from 'react';

const warhammerThemes = ['khorne', 'nurgle', 'slaanesh', 'tzeentch'] as const;
export const catTasksThemes = ['light', 'dark', ...warhammerThemes] as const;

export type CatTasksTheme = (typeof catTasksThemes)[number];
export type WarhammerTheme = (typeof warhammerThemes)[number];

const warhammerThemeSet = new Set<CatTasksTheme>(warhammerThemes);

export function getCatTasksTheme(value: string | null): CatTasksTheme {
    return catTasksThemes.find(theme => theme === value) ?? 'light';
}

export function isWarhammerTheme(theme: CatTasksTheme): theme is WarhammerTheme {
    return warhammerThemeSet.has(theme);
}

export type CatTasksThemeContextValue = {
    readonly theme: CatTasksTheme;
    readonly setTheme: (theme: CatTasksTheme) => void;
    readonly motionEnabled: boolean;
};

export const CatTasksThemeContext = createContext<CatTasksThemeContextValue | null>(null);

export function useCatTasksTheme(): CatTasksThemeContextValue {
    const value = useContext(CatTasksThemeContext);
    if (!value) throw new Error('useCatTasksTheme must be used inside TaskDashboard.');
    return value;
}

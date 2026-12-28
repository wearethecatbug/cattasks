"use client";
import React from "react";
import styles from "./TextureActionButton.module.css";
import {useTaskContext} from "../../context/TaskProvider";

interface MainBtnRunCodeProps {
    readonly isPending?: boolean;
    readonly material: "linen" | "wood";
    readonly run: (focusOrigin?: HTMLButtonElement) => Promise<boolean>;
}

export default function MainBtnRunCode({isPending = false, material, run}: MainBtnRunCodeProps) {
    const {selectedWorkspace} = useTaskContext();

    const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
        void run(event.currentTarget);
    };

    return (
        <button
            type="button"
            className={styles.button}
            aria-label="Run Code"
            onClick={handleClick}
            disabled={!selectedWorkspace || isPending}
            aria-busy={isPending || undefined}
            data-variant="run"
            data-material={material}
            data-pending={isPending || undefined}
        >
            <span className={styles.icon} aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="currentColor">
                    <path d="M8 5.5v13l10-6.5z" />
                </svg>
            </span>
            <span className={styles.label}>Run</span>
        </button>
    );
}

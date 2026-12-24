// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { useState } from "react";
import { afterEach, expect, test } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import messages from "../../../../messages/en.json";
import { DeepModeToggle } from "./deepModeToggle";

const Harness = () => {
    const [pressed, setPressed] = useState(false);
    return (
        <NextIntlClientProvider locale="en" messages={messages}>
            <TooltipProvider>
                <DeepModeToggle pressed={pressed} onPressedChange={setPressed} />
            </TooltipProvider>
        </NextIntlClientProvider>
    );
};

afterEach(cleanup);

test('shows that deep mode is on after a click', () => {
    render(<Harness />);
    const toggle = screen.getByRole('button', { name: 'Deep mode' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.getAttribute('data-state')).toBe('off');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    // The highlight is styled with `data-[state=on]`.
    expect(toggle.getAttribute('data-state')).toBe('on');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.getAttribute('data-state')).toBe('off');
});

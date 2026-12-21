import { test, expect } from '@playwright/test';

test.describe('Theme toggle', () => {
  test.use({
    // Clear storage so first visit is always dark
    storageState: { cookies: [], origins: [] },
  });

  test('first visit defaults to dark mode', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const btn = page.locator('#themeToggle');
    await expect(btn).toHaveText('Light mode');
    await expect(btn).toHaveAttribute('aria-checked', 'false');
    await expect(btn).toHaveAttribute('aria-label', /light mode/i);
  });

  test('toggle switches to light mode and persists across reload', async ({ page }) => {
    await page.goto('/');
    await page.locator('#themeToggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    const btn = page.locator('#themeToggle');
    await expect(btn).toHaveText('Dark mode');
    await expect(btn).toHaveAttribute('aria-checked', 'true');
    await expect(btn).toHaveAttribute('aria-label', /dark mode/i);

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.locator('#themeToggle')).toHaveText('Dark mode');
    await expect(page.locator('#themeToggle')).toHaveAttribute('aria-checked', 'true');
  });

  test('toggle back to dark mode and persists across reload', async ({ page }) => {
    await page.goto('/');
    await page.locator('#themeToggle').click(); // light
    await page.locator('#themeToggle').click(); // dark
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('#themeToggle')).toHaveText('Light mode');
    await expect(page.locator('#themeToggle')).toHaveAttribute('aria-checked', 'false');

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('#themeToggle')).toHaveText('Light mode');
  });

  test('invalid localStorage falls back to dark', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('reddit-reader-theme', 'purple');
    });
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });
});

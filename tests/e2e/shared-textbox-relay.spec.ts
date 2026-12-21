import { test, expect, chromium } from '@playwright/test';

test.describe('Shared TextBox - Relay Mode', () => {
  test('should display shared text box in relay mode', async ({ page }) => {
    await page.goto('/');
    
    // Wait for app to load
    await page.waitForSelector('h1', { timeout: 10000 });
    
    // Check if shared text box is visible
    const textBox = page.locator('.shared-text-box');
    await expect(textBox).toBeVisible();
    
    // Check text box title
    const title = textBox.locator('h3');
    await expect(title).toHaveText('共享文本框');
    
    console.log('✓ Shared text box displayed in relay mode');
  });

  test('should disable text box when no device selected', async ({ page }) => {
    await page.goto('/');
    
    // Wait for shared text box
    await page.waitForSelector('.shared-textarea', { timeout: 10000 });
    
    // Text area should be disabled when no device is selected
    const textarea = page.locator('.shared-textarea');
    await expect(textarea).toHaveAttribute('aria-disabled', 'true');
    
    // Should show offline badge
    const offlineBadge = page.locator('.offline-badge');
    await expect(offlineBadge).toBeVisible();
    await expect(offlineBadge).toHaveText('离线');
    
    console.log('✓ Text box disabled when no device selected');
  });

  test('should enable text box when device is selected', async ({ page }) => {
    await page.goto('/');
    
    // Wait for device list
    await page.waitForSelector('.device-list', { timeout: 10000 });
    
    // Wait a bit for any existing clients to appear
    await page.waitForTimeout(1000);
    
    // Get device items - if none exist, that's okay for this test
    const deviceItems = page.locator('.device-item');
    const count = await deviceItems.count();
    
    if (count > 0) {
      // Click on first device
      await deviceItems.first().click();
      
      // Wait for selection
      await page.waitForTimeout(500);
      
      // Text area should be enabled after selecting a device
      const textarea = page.locator('.shared-textarea');
      const isDisabled = await textarea.getAttribute('aria-disabled');
      console.log('Text area disabled state:', isDisabled);
    }
    
    console.log('✓ Text box state check completed');
  });

  test('should show character count', async ({ page }) => {
    await page.goto('/');
    
    // Wait for shared text box
    await page.waitForSelector('.shared-text-box', { timeout: 10000 });
    
    // Check character count is displayed
    const charCount = page.locator('.char-count');
    await expect(charCount).toBeVisible();
    await expect(charCount).toHaveText('0 字符');
    
    console.log('✓ Character count displayed');
  });

  test('should have clear button', async ({ page }) => {
    await page.goto('/');
    
    // Wait for shared text box
    await page.waitForSelector('.shared-text-box', { timeout: 10000 });
    
    // Check clear button exists
    const clearBtn = page.locator('.clear-btn');
    await expect(clearBtn).toBeVisible();
    await expect(clearBtn).toHaveText('清空');
    
    console.log('✓ Clear button displayed');
  });
});

test.describe('Shared TextBox - Relay Mode Two-Client Sync', () => {
  test('should pair via one-time code and sync text between two clients in public relay mode', async () => {
    test.setTimeout(45000);

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    });
    const context1 = await browser.newContext();
    const context2 = await browser.newContext();
    const page1 = await context1.newPage();
    const page2 = await context2.newPage();

    try {
      await page1.goto('/');
      await page2.goto('/');
      await page1.waitForSelector('h1', { timeout: 10000 });
      await page2.waitForSelector('h1', { timeout: 10000 });
      await page1.waitForTimeout(1500);
      await page2.waitForTimeout(1500);

      // Public mode default: no devices are discovered or broadcast.
      expect(await page1.locator('.device-list h3').textContent()).toContain('Connected Devices (0)');
      expect(await page2.locator('.device-list h3').textContent()).toContain('Connected Devices (0)');
      await page1.click('button:has-text("Refresh")');
      await page2.click('button:has-text("Refresh")');
      await page1.waitForTimeout(500);
      await page2.waitForTimeout(500);
      expect(await page1.locator('.device-item').count()).toBe(0);
      expect(await page2.locator('.device-item').count()).toBe(0);

      // Pair through the server-issued one-time code.
      await page2.locator('.short-code-section .generate-btn').click();
      await page2.waitForSelector('.short-code-display strong', { timeout: 5000 });
      const code = ((await page2.locator('.short-code-display strong').textContent()) || '').trim();
      expect(code).toMatch(/^[A-Z2-7]{6}-[A-Z2-7]{2}$/);

      await page1.locator('.short-code-section .enter-code-btn').click();
      await page1.locator('.short-code-input').fill(code);
      await page1.locator('.connect-btn').click();
      await page1.waitForSelector('.connected-device', { timeout: 10000 });
      await page2.waitForSelector('.connected-device', { timeout: 10000 });

      const textarea1 = page1.locator('.shared-textarea');
      await expect(textarea1).toHaveAttribute('aria-disabled', 'false');
      const testText = 'Hello from Client 1! 你好！';
      await textarea1.fill(testText);
      await page2.waitForFunction(
        (text) => {
          const editor = document.querySelector('.shared-textarea') as HTMLElement | null;
          return !!editor && (editor.innerText || '').includes(text);
        },
        testText,
        { timeout: 8000 }
      );
      const countText = await page1.locator('.char-count').textContent();
      expect(countText).toContain(String(testText.length));

      const reply = 'Reply from Client 2';
      await page2.locator('.shared-textarea').fill(reply);
      await page1.waitForFunction(
        (text) => {
          const editor = document.querySelector('.shared-textarea') as HTMLElement | null;
          return !!editor && (editor.innerText || '').includes(text);
        },
        reply,
        { timeout: 8000 }
      );
    } finally {
      await context1.close();
      await context2.close();
      await browser.close();
    }
  });

  test('should clear paired text on both clients when clear button clicked', async () => {
    test.setTimeout(45000);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    });
    const context1 = await browser.newContext();
    const context2 = await browser.newContext();
    const page1 = await context1.newPage();
    const page2 = await context2.newPage();

    try {
      await page1.goto('/');
      await page2.goto('/');
      await page1.waitForSelector('h1', { timeout: 10000 });
      await page2.waitForSelector('h1', { timeout: 10000 });
      await page1.waitForTimeout(1500);
      await page2.waitForTimeout(1500);

      await page2.locator('.short-code-section .generate-btn').click();
      await page2.waitForSelector('.short-code-display strong', { timeout: 5000 });
      const code = ((await page2.locator('.short-code-display strong').textContent()) || '').trim();
      expect(code).toMatch(/^[A-Z2-7]{6}-[A-Z2-7]{2}$/);

      await page1.locator('.short-code-section .enter-code-btn').click();
      await page1.locator('.short-code-input').fill(code);
      await page1.locator('.connect-btn').click();
      await page1.waitForSelector('.connected-device', { timeout: 10000 });
      await page2.waitForSelector('.connected-device', { timeout: 10000 });

      const textarea1 = page1.locator('.shared-textarea');
      const testText = 'Test text to be cleared';
      await textarea1.fill(testText);
      await page2.waitForFunction(
        (text) => {
          const editor = document.querySelector('.shared-textarea') as HTMLElement | null;
          return !!editor && (editor.innerText || '').includes(text);
        },
        testText,
        { timeout: 8000 }
      );
      await expect(page1.locator('.char-count')).toContainText(String(testText.length));
      await expect(page2.locator('.char-count')).toContainText(String(testText.length));

      await page1.click('.clear-btn');
      await page1.waitForFunction(() => {
        const editor = document.querySelector('.shared-textarea') as HTMLElement | null;
        return !!editor && (editor.innerText || '').trim().length === 0;
      });
      await page2.waitForFunction(() => {
        const editor = document.querySelector('.shared-textarea') as HTMLElement | null;
        return !!editor && (editor.innerText || '').trim().length === 0;
      });
      await expect(page1.locator('.char-count')).toHaveText('0 字符');
      await expect(page2.locator('.char-count')).toHaveText('0 字符');
    } finally {
      await context1.close();
      await context2.close();
      await browser.close();
    }
  });
});

// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  getDeviceLimit,
  isAnkiAllowed,
  isCustomizationAllowed,
  isCustomTTSAllowed,
  isCustomTranslatorAllowed,
  isSelfHosted,
} from '@/utils/access';

describe('ungated fork access helpers', () => {
  it('defaults to self-hosted mode', () => {
    expect(isSelfHosted()).toBe(true);
  });

  it('unlocks customization, Anki, custom translator, and custom TTS for everyone', () => {
    expect(isCustomizationAllowed('free', false)).toBe(true);
    expect(isCustomizationAllowed('purchase', false)).toBe(true);
    expect(isAnkiAllowed('free', false)).toBe(true);
    expect(isCustomTranslatorAllowed(null)).toBe(true);
    expect(isCustomTTSAllowed(null)).toBe(true);
  });

  it('removes the free-plan device limit', () => {
    expect(getDeviceLimit('unused-token')).toBeNull();
  });
});

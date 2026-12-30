import type { EvaApi } from '../../main/preload';

declare global {
  interface Window {
    eva: EvaApi;
  }
}

export const api: EvaApi = window.eva;

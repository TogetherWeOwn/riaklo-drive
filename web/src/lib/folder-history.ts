import { createContext } from 'svelte';

export const [getFolderHistory, setFolderHistory] = createContext<{
  guard?: (event: PopStateEvent) => void;
}>();

import type { Tool } from "../engine/tool";
import { deleteNote, saveNote, searchNotes } from "./notes";
import { remember } from "./remember";
import { webSearch } from "./web-search";

/** 도구를 추가하려면 파일을 만들고 여기에 한 줄을 더한다. */
export const TOOLS: Tool[] = [webSearch, saveNote, searchNotes, deleteNote, remember];

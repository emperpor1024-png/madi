/** 이렇게만 말하면 시킨 일이 아니라 말하는 화면을 닫으라는 뜻이다. */
export const isDone = (text: string): boolean => /^(그만|됐어|닫아|닫아 ?줘|고마워|끝)(요)?[.!]?$/.test(text);

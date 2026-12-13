import { createContext, useContext } from 'react';

export const chatSizes = ['Small', 'Medium', 'Large'] as const;
export type ChatSize = (typeof chatSizes)[number];

export const ChatSizeContext = createContext<{ size: ChatSize; setSize: (size: ChatSize) => void }>(
  {
    size: 'Medium',
    setSize: () => {},
  },
);

export const useChatSize = () => useContext(ChatSizeContext);

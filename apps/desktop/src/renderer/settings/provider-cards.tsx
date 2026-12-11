import type { ChatCatalogChange, ChatCatalogRead, ChatFamily } from '@crewkite/contracts';
import { AnthropicCard } from './anthropic-card.tsx';
import { GoogleCard } from './google-card.tsx';
import { LocalCard } from './local-card.tsx';
import { OpenAiCard } from './openai-card.tsx';
import type { CardProps } from './provider-card.tsx';
import { XaiCard } from './xai-card.tsx';

/** One provider's card, the same one in Settings and in onboarding, found by family. */
export function ProviderCardFor({
  family,
  catalog,
  modelRead,
  ...shared
}: Omit<CardProps, 'entry'> & {
  family: ChatFamily;
  catalog: ChatCatalogRead | null;
  modelRead: ChatCatalogChange | null;
}) {
  const props: CardProps = {
    ...shared,
    entry: catalog?.families.find((value) => value.family === family),
  };
  switch (family) {
    case 'openai':
      return <OpenAiCard {...props} modelRead={modelRead} />;
    case 'anthropic':
      return <AnthropicCard {...props} />;
    case 'google':
      return <GoogleCard {...props} />;
    case 'xai':
      return <XaiCard {...props} />;
    case 'local':
      return <LocalCard {...props} />;
  }
}

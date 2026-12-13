/**
 * The media renderer with react-player loaded: the props it gives the player (react-player 3 reads `src`, 2 reads
 * `url`), the link it shows for a SoundCloud track react-player 3 cannot play, and the major the esm.sh fallback loads.
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { runtimeImportWithFallback } from '../common/lazy-import';
import { AudioRenderer, VideoRenderer } from '../media';

const playerProps: Array<Record<string, unknown>> = [];
let canPlay: ((url: string) => boolean) | undefined;

jest.mock('../common/lazy-import', () => ({
  ...jest.requireActual('../common/lazy-import'),
  runtimeImportWithFallback: jest.fn(() => new Promise(() => undefined)),
}));

jest.mock('../common/use-lazy-module', () => ({
  useLazyModule: () => {
    const ReactPlayer = (props: Record<string, unknown>) => {
      playerProps.push(props);
      return React.createElement('div', { className: 'fake-player' });
    };
    return { default: Object.assign(ReactPlayer, { canPlay }) };
  },
}));

describe('Media renderers with react-player', () => {
  beforeEach(() => {
    playerProps.length = 0;
    canPlay = undefined;
  });

  it('gives a video its URL as src (react-player 3) and url (react-player 2)', () => {
    renderToStaticMarkup(new VideoRenderer().render('https://example.com/clip.mp4'));

    expect(playerProps[0]).toMatchObject({ src: 'https://example.com/clip.mp4', url: 'https://example.com/clip.mp4' });
  });

  it('gives an audio file its URL as src and url', () => {
    renderToStaticMarkup(new AudioRenderer().render('https://example.com/song.mp3'));

    expect(playerProps[0]).toMatchObject({ src: 'https://example.com/song.mp3', url: 'https://example.com/song.mp3' });
  });

  it('links to a SoundCloud track the player cannot play (react-player 3)', () => {
    canPlay = () => false;

    const html = renderToStaticMarkup(new AudioRenderer().render('https://soundcloud.com/artist/track'));

    expect(playerProps).toHaveLength(0);
    expect(html).toContain('href="https://soundcloud.com/artist/track"');
  });

  it('plays a SoundCloud track the player can play (react-player 2)', () => {
    canPlay = () => true;

    renderToStaticMarkup(new AudioRenderer().render('https://soundcloud.com/artist/track'));

    expect(playerProps[0]).toMatchObject({ url: 'https://soundcloud.com/artist/track' });
  });

  it('loads react-player 3 from esm.sh when the package is not installed', () => {
    expect(runtimeImportWithFallback).toHaveBeenCalledWith(
      'react-player',
      'https://esm.sh/react-player@3?external=react,react-dom',
    );
  });
});

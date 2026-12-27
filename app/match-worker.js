// Runs the page matching in the background so the window stays responsive.
// Send every old page first, then scans; each scan gets one answer back.

import { findPage, prepare } from './match.js';

const pages = [];

onmessage = ({ data: { page, scan, grey, width, height } }) => {
  const picture = prepare(grey, width, height);
  if (scan === undefined) {
    pages[page] = picture;
    return;
  }
  const { best, sure } = findPage(picture, pages);
  postMessage({ scan, page: sure ? best : null });
};

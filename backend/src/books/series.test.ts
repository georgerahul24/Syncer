import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSeriesLine, searchTitles, normalize } from './series.js';

import { startTestServer, TestClient } from '../test/helpers.js';

test('parses free-text series lines from Open Library', () => {
  assert.deepEqual(parseSeriesLine('Throne of Glass, Book 7'), { name: 'Throne of Glass', index: 7 });
  assert.deepEqual(parseSeriesLine('Throne of glass ; 7'), { name: 'Throne of glass', index: 7 });
  assert.deepEqual(parseSeriesLine('Discworld #12'), { name: 'Discworld', index: 12 });
  assert.deepEqual(parseSeriesLine('The Expanse (Volume 3)'), { name: 'The Expanse', index: 3 });
  assert.deepEqual(parseSeriesLine('Mistborn series'), { name: 'Mistborn', index: null });
  assert.deepEqual(parseSeriesLine('Harry Potter'), { name: 'Harry Potter', index: null });
  assert.deepEqual(parseSeriesLine('The Wheel of Time, bk. 4.5'), { name: 'The Wheel of Time', index: 4.5 });
  assert.equal(parseSeriesLine('7'), null);
});

test('searches with and without the extras store titles carry', () => {
  assert.deepEqual(searchTitles('Kingdom of Ash (Throne of Glass Book 7)'), ['Kingdom of Ash']);
  assert.deepEqual(searchTitles('Dune: Deluxe Edition'), ['Dune: Deluxe Edition', 'Dune']);
  assert.deepEqual(searchTitles('The Way of Kings'), ['The Way of Kings']);
});

test('normalizes titles for comparison', () => {
  assert.equal(normalize('Harry Potter & the Philosopher’s Stone'), 'harry potter and the philosopher s stone');
  assert.equal(normalize('Les Misérables'), 'les miserables');
});

const { baseUrl } = await startTestServer();

test('sets a series by hand, and clears it again', async () => {
  const client = new TestClient(baseUrl);
  await client.register();
  const up = await client.upload('text', 'kingdom-of-ash.txt', { type: 'text/plain' });
  const book = await up.json();
  assert.equal(book.series, null);

  let res = await client.put(`/api/books/${book.id}/series`, { series: '  Throne of Glass ', seriesIndex: 7 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { series: 'Throne of Glass', seriesIndex: 7, seriesSource: 'manual' });
  const got = await (await client.get(`/api/books/${book.id}`)).json();
  assert.equal(got.series, 'Throne of Glass');
  assert.equal(got.seriesIndex, 7);

  res = await client.put(`/api/books/${book.id}/series`, { series: 'X', seriesIndex: -1 });
  assert.equal(res.status, 400);

  res = await client.put(`/api/books/${book.id}/series`, { series: null, seriesIndex: null });
  assert.deepEqual(await res.json(), { series: null, seriesIndex: null, seriesSource: 'manual' });
});

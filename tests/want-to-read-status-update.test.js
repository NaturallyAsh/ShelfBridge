import { describe, it, mock } from 'node:test';
import assert from 'node:assert';
import { HardcoverClient } from '../src/hardcover-client.js';

/**
 * Test suite for Want to Read status update feature
 * Verifies that books in "Want to Read" status (status_id = 1) are automatically
 * updated to "Currently Reading" (status_id = 2) when their reading progress is synced.
 *
 * Status IDs:
 * 1 = Want to Read
 * 2 = Currently Reading
 * 3 = Read (Completed)
 */

describe('HardcoverClient - Want to Read Status Update', () => {
  const mockToken = 'test-token';
  const mockUserBookId = 123;
  const mockEditionId = 456;
  const mockReadId = 789;
  const mockCurrentProgress = 50; // pages or seconds
  const mockProgressPercentage = 25.5;

  describe('getBookCurrentProgress - First Progress Sync', () => {
    it('should preserve user_book when no reading progress exists', async () => {
      const client = new HardcoverClient(mockToken);

      client._executeQuery = mock.fn(async () => ({
        user_book_reads: [],
        user_books: [
          {
            id: mockUserBookId,
            status_id: 1,
          },
        ],
      }));

      const result = await client.getBookCurrentProgress(mockUserBookId);

      assert.deepStrictEqual(result, {
        latest_read: null,
        user_book: {
          id: mockUserBookId,
          status_id: 1,
        },
        has_progress: false,
      });
    });

    it('should update Want to Read status before inserting first progress', async () => {
      let currentStatus = 1;
      const client = new HardcoverClient(mockToken);
      const callOrder = [];

      client._executeQuery = mock.fn(async () => ({
        user_book_reads: [],
        user_books: [
          {
            id: mockUserBookId,
            status_id: currentStatus,
          },
        ],
      }));
      client.updateBookStatus = mock.fn(async (userBookId, statusId) => {
        currentStatus = statusId;
        callOrder.push('updateBookStatus');
        return { id: userBookId, status_id: statusId };
      });
      client.insertUserBookRead = mock.fn(async () => {
        callOrder.push('insertUserBookRead');
        return {
          id: mockReadId,
          progress_seconds: mockCurrentProgress,
        };
      });

      const result = await client.updateReadingProgress(
        mockUserBookId,
        mockCurrentProgress,
        mockProgressPercentage,
        mockEditionId,
        true,
        '2024-01-01',
      );

      assert.deepStrictEqual(client.updateBookStatus.mock.calls[0].arguments, [
        mockUserBookId,
        2,
      ]);
      assert.deepStrictEqual(
        client.insertUserBookRead.mock.calls[0].arguments,
        [
          mockUserBookId,
          mockCurrentProgress,
          mockEditionId,
          '2024-01-01',
          true,
        ],
      );
      assert.deepStrictEqual(callOrder, [
        'updateBookStatus',
        'insertUserBookRead',
      ]);
      assert.deepStrictEqual(result._statusInfo, {
        currentStatusId: 2,
        statusWasUpdated: true,
      });
    });
  });

  describe('updateReadingProgress - Status Transition Tests', () => {
    it('should update status from Want to Read (1) to Currently Reading (2)', async () => {
      let currentStatus = 1;
      const client = new HardcoverClient(mockToken);

      // Mock book with Want to Read status
      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: true,
        latest_read: {
          id: mockReadId,
          progress_pages: 10,
          edition: { id: mockEditionId, pages: 200 },
        },
        user_book: {
          id: mockUserBookId,
          status_id: currentStatus, // Want to Read
        },
      }));

      // Mock updateBookStatus to verify it's called
      client.updateBookStatus = mock.fn(async (userBookId, statusId) => {
        currentStatus = statusId;
        return { id: userBookId, status_id: statusId };
      });

      // Mock _shouldCreateNewReadingSession to return false
      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: false,
        isRegression: false,
      }));

      // Mock progress update
      client._executeQuery = mock.fn(async () => ({
        update_user_book_read: {
          user_book_read: {
            id: mockReadId,
            progress_pages: mockCurrentProgress,
          },
        },
      }));

      // Execute the test
      await client.updateReadingProgress(
        mockUserBookId,
        mockCurrentProgress,
        mockProgressPercentage,
        mockEditionId,
        false, // useSeconds
        '2024-01-01',
      );

      // Verify updateBookStatus was called with correct parameters
      assert.strictEqual(
        client.updateBookStatus.mock.calls.length,
        1,
        'updateBookStatus should be called once',
      );
      assert.deepStrictEqual(
        client.updateBookStatus.mock.calls[0].arguments,
        [mockUserBookId, 2],
        'updateBookStatus should be called with status_id = 2',
      );
    });

    it('should NOT update status when already Currently Reading (2)', async () => {
      const client = new HardcoverClient(mockToken);

      // Mock book with Currently Reading status
      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: true,
        latest_read: {
          id: mockReadId,
          progress_pages: 50,
          edition: { id: mockEditionId, pages: 200 },
        },
        user_book: {
          id: mockUserBookId,
          status_id: 2, // Currently Reading
        },
      }));

      // Mock updateBookStatus (should not be called)
      client.updateBookStatus = mock.fn(async (userBookId, statusId) => ({
        id: userBookId,
        status_id: statusId,
      }));

      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: false,
        isRegression: false,
      }));

      client._executeQuery = mock.fn(async () => ({
        update_user_book_read: {
          user_book_read: {
            id: mockReadId,
            progress_pages: mockCurrentProgress,
          },
        },
      }));

      // Execute the test
      await client.updateReadingProgress(
        mockUserBookId,
        mockCurrentProgress,
        mockProgressPercentage,
        mockEditionId,
        false,
        '2024-01-01',
      );

      // Verify updateBookStatus was NOT called
      assert.strictEqual(
        client.updateBookStatus.mock.calls.length,
        0,
        'updateBookStatus should NOT be called for status_id = 2',
      );
    });

    // Fork behavior: a re-read (Read), Paused or Did Not Finish book with
    // live progress moves to Currently Reading, like Want to Read does.
    for (const [statusId, label] of [
      [3, 'Read (a re-read)'],
      [4, 'Paused'],
      [5, 'Did Not Finish'],
    ]) {
      it(`should move ${label} (${statusId}) to Currently Reading`, async () => {
        let currentStatus = statusId;
        const client = new HardcoverClient(mockToken);

        client.getBookCurrentProgress = mock.fn(async () => ({
          has_progress: true,
          latest_read: {
            id: mockReadId,
            progress_pages: 10,
            edition: { id: mockEditionId, pages: 200 },
          },
          user_book: { id: mockUserBookId, status_id: currentStatus },
        }));
        client.updateBookStatus = mock.fn(async (userBookId, newStatus) => {
          currentStatus = newStatus;
          return { id: userBookId, status_id: newStatus };
        });
        client._shouldCreateNewReadingSession = mock.fn(() => ({
          createNew: false,
          isRegression: false,
        }));
        client._executeQuery = mock.fn(async () => ({
          update_user_book_read: {
            user_book_read: {
              id: mockReadId,
              progress_pages: mockCurrentProgress,
            },
          },
        }));

        const result = await client.updateReadingProgress(
          mockUserBookId,
          mockCurrentProgress,
          mockProgressPercentage,
          mockEditionId,
          false,
          '2024-01-01',
        );

        assert.deepStrictEqual(
          client.updateBookStatus.mock.calls[0].arguments,
          [mockUserBookId, 2],
        );
        assert.deepStrictEqual(result._statusInfo, {
          currentStatusId: 2,
          statusWasUpdated: true,
        });
      });
    }

    describe('duplicate read Hardcover opens on reopen', () => {
      const openRead = {
        id: 100,
        progress_seconds: 3000,
        started_at: '2026-11-12',
        finished_at: null,
      };
      const autoRead = {
        id: 200,
        progress_seconds: 3000,
        started_at: '2026-11-12',
        finished_at: null,
      };

      // Hardcover state: status flips on updateBookStatus, the transition
      // opens autoRead, and deleting it brings openRead back as latest.
      function reopenClient({ before, deleteWorks = true }) {
        const client = new HardcoverClient(mockToken);
        let status = 3;
        let reads = [before];
        client.getBookCurrentProgress = mock.fn(async () => ({
          has_progress: reads.length > 0,
          latest_read: reads[0] ?? null,
          user_book: { id: mockUserBookId, status_id: status },
        }));
        client.updateBookStatus = mock.fn(async (id, statusId) => {
          status = statusId;
          reads = [autoRead, ...reads];
          return { id, status_id: statusId };
        });
        client.deleteUserBookRead = mock.fn(async readId => {
          if (!deleteWorks) return false;
          reads = reads.filter(r => r.id !== readId);
          return true;
        });
        client._executeQuery = mock.fn(async (_mutation, variables) => ({
          update_user_book_read: {
            user_book_read: {
              id: variables.id,
              progress: 6,
              progress_seconds: variables.seconds,
            },
          },
        }));
        return client;
      }

      const sync = client =>
        client.updateReadingProgress(
          mockUserBookId,
          3500,
          6,
          mockEditionId,
          true,
          null,
        );

      it('removes the new read and keeps writing to the open one', async () => {
        const client = reopenClient({ before: openRead });

        const result = await sync(client);

        assert.deepStrictEqual(
          client.deleteUserBookRead.mock.calls.map(c => c.arguments[0]),
          [autoRead.id],
        );
        assert.strictEqual(result.id, openRead.id);
        assert.strictEqual(result._statusInfo.statusWasUpdated, true);
      });

      it('still writes progress when the delete fails', async () => {
        const client = reopenClient({ before: openRead, deleteWorks: false });

        const result = await sync(client);

        assert.strictEqual(client.deleteUserBookRead.mock.calls.length, 1);
        assert.strictEqual(result.id, autoRead.id);
      });

      it('keeps the new read when the earlier one was finished', async () => {
        const finished = { ...openRead, finished_at: '2019-09-17' };
        const client = reopenClient({ before: finished });

        const result = await sync(client);

        assert.strictEqual(client.deleteUserBookRead.mock.calls.length, 0);
        assert.strictEqual(result.id, autoRead.id);
      });
    });

    it('should leave a Read book alone once it is 95% or more done', async () => {
      const client = new HardcoverClient(mockToken);

      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: true,
        latest_read: {
          id: mockReadId,
          progress_pages: 190,
          edition: { id: mockEditionId, pages: 200 },
        },
        user_book: { id: mockUserBookId, status_id: 3 },
      }));
      client.updateBookStatus = mock.fn(async (userBookId, statusId) => ({
        id: userBookId,
        status_id: statusId,
      }));
      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: false,
        isRegression: false,
      }));
      client._executeQuery = mock.fn(async () => ({
        update_user_book_read: {
          user_book_read: { id: mockReadId, progress_pages: 195 },
        },
      }));

      const result = await client.updateReadingProgress(
        mockUserBookId,
        195,
        97.5,
        mockEditionId,
        false,
        '2024-01-01',
      );

      assert.strictEqual(client.updateBookStatus.mock.calls.length, 0);
      assert.strictEqual(result._statusInfo.currentStatusId, 3);
    });

    it('should update status for audiobooks with seconds', async () => {
      let currentStatus = 1;
      const client = new HardcoverClient(mockToken);
      const mockAudioSeconds = 3600; // 1 hour

      // Mock book with Want to Read status (audiobook)
      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: true,
        latest_read: {
          id: mockReadId,
          progress_seconds: 1000,
          edition: { id: mockEditionId, audio_seconds: 10000 },
        },
        user_book: {
          id: mockUserBookId,
          status_id: currentStatus, // Want to Read
        },
      }));

      client.updateBookStatus = mock.fn(async (userBookId, statusId) => {
        currentStatus = statusId;
        return { id: userBookId, status_id: statusId };
      });

      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: false,
        isRegression: false,
      }));

      client._executeQuery = mock.fn(async () => ({
        update_user_book_read: {
          user_book_read: {
            id: mockReadId,
            progress_seconds: mockAudioSeconds,
          },
        },
      }));

      // Execute the test with useSeconds = true
      await client.updateReadingProgress(
        mockUserBookId,
        mockAudioSeconds,
        36.0, // progress percentage
        mockEditionId,
        true, // useSeconds
        '2024-01-01',
      );

      // Verify updateBookStatus was called
      assert.strictEqual(
        client.updateBookStatus.mock.calls.length,
        1,
        'updateBookStatus should be called for audiobooks',
      );
      assert.deepStrictEqual(client.updateBookStatus.mock.calls[0].arguments, [
        mockUserBookId,
        2,
      ]);
    });
  });

  describe('updateReadingProgress - Edge Cases', () => {
    it('should handle missing user_book gracefully', async () => {
      const client = new HardcoverClient(mockToken);

      // Mock progress without user_book data
      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: true,
        latest_read: {
          id: mockReadId,
          progress_pages: 10,
          edition: { id: mockEditionId, pages: 200 },
        },
        user_book: null, // No user_book data
      }));

      client.updateBookStatus = mock.fn(async (userBookId, statusId) => ({
        id: userBookId,
        status_id: statusId,
      }));

      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: false,
        isRegression: false,
      }));

      client._executeQuery = mock.fn(async () => ({
        update_user_book_read: {
          user_book_read: {
            id: mockReadId,
            progress_pages: mockCurrentProgress,
          },
        },
      }));

      // Should not throw an error
      await client.updateReadingProgress(
        mockUserBookId,
        mockCurrentProgress,
        mockProgressPercentage,
        mockEditionId,
        false,
        '2024-01-01',
      );

      // Verify updateBookStatus was NOT called (no status to check)
      assert.strictEqual(
        client.updateBookStatus.mock.calls.length,
        0,
        'updateBookStatus should NOT be called when user_book is null',
      );
    });

    it('should handle missing status_id gracefully', async () => {
      const client = new HardcoverClient(mockToken);

      // Mock user_book without status_id
      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: true,
        latest_read: {
          id: mockReadId,
          progress_pages: 10,
          edition: { id: mockEditionId, pages: 200 },
        },
        user_book: {
          id: mockUserBookId,
          // No status_id field
        },
      }));

      client.updateBookStatus = mock.fn(async (userBookId, statusId) => ({
        id: userBookId,
        status_id: statusId,
      }));

      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: false,
        isRegression: false,
      }));

      client._executeQuery = mock.fn(async () => ({
        update_user_book_read: {
          user_book_read: {
            id: mockReadId,
            progress_pages: mockCurrentProgress,
          },
        },
      }));

      // Should not throw an error
      await client.updateReadingProgress(
        mockUserBookId,
        mockCurrentProgress,
        mockProgressPercentage,
        mockEditionId,
        false,
        '2024-01-01',
      );

      // Verify updateBookStatus was NOT called
      assert.strictEqual(
        client.updateBookStatus.mock.calls.length,
        0,
        'updateBookStatus should NOT be called when status_id is missing',
      );
    });

    it('should handle status_id = 0 (edge case)', async () => {
      const client = new HardcoverClient(mockToken);

      // Mock book with status_id = 0 (unknown status)
      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: true,
        latest_read: {
          id: mockReadId,
          progress_pages: 10,
          edition: { id: mockEditionId, pages: 200 },
        },
        user_book: {
          id: mockUserBookId,
          status_id: 0, // Edge case: status 0
        },
      }));

      client.updateBookStatus = mock.fn(async (userBookId, statusId) => ({
        id: userBookId,
        status_id: statusId,
      }));

      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: false,
        isRegression: false,
      }));

      client._executeQuery = mock.fn(async () => ({
        update_user_book_read: {
          user_book_read: {
            id: mockReadId,
            progress_pages: mockCurrentProgress,
          },
        },
      }));

      // Execute the test
      await client.updateReadingProgress(
        mockUserBookId,
        mockCurrentProgress,
        mockProgressPercentage,
        mockEditionId,
        false,
        '2024-01-01',
      );

      // status_id = 0 is falsy, so updateBookStatus should NOT be called
      assert.strictEqual(
        client.updateBookStatus.mock.calls.length,
        0,
        'updateBookStatus should NOT be called when status_id = 0',
      );
    });

    it('should NOT update status for Ignored (6) or unknown status IDs', async () => {
      const client = new HardcoverClient(mockToken);

      // Ignored is the user's explicit choice; the fork leaves it alone.
      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: true,
        latest_read: {
          id: mockReadId,
          progress_pages: 10,
          edition: { id: mockEditionId, pages: 200 },
        },
        user_book: {
          id: mockUserBookId,
          status_id: 6, // Ignored
        },
      }));

      client.updateBookStatus = mock.fn(async (userBookId, statusId) => ({
        id: userBookId,
        status_id: statusId,
      }));

      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: false,
        isRegression: false,
      }));

      client._executeQuery = mock.fn(async () => ({
        update_user_book_read: {
          user_book_read: {
            id: mockReadId,
            progress_pages: mockCurrentProgress,
          },
        },
      }));

      // Execute the test
      await client.updateReadingProgress(
        mockUserBookId,
        mockCurrentProgress,
        mockProgressPercentage,
        mockEditionId,
        false,
        '2024-01-01',
      );

      // Verify updateBookStatus was NOT called (only status_id = 1 is updated)
      assert.strictEqual(
        client.updateBookStatus.mock.calls.length,
        0,
        'updateBookStatus should NOT be called for unknown status_id',
      );
    });

    it('should handle new reading session creation with Want to Read status', async () => {
      let currentStatus = 1;
      const client = new HardcoverClient(mockToken);

      // Mock book with Want to Read status but should create new session
      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: false,
        latest_read: null,
        user_book: {
          id: mockUserBookId,
          status_id: currentStatus, // Want to Read
        },
      }));

      client.updateBookStatus = mock.fn(async (userBookId, statusId) => {
        currentStatus = statusId;
        return { id: userBookId, status_id: statusId };
      });

      // Mock _shouldCreateNewReadingSession to return true
      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: true,
        reason: 'No existing progress',
      }));

      // Mock insertUserBookRead for new session
      client.insertUserBookRead = mock.fn(async () => ({
        id: mockReadId,
        progress_pages: mockCurrentProgress,
      }));

      // Execute the test
      await client.updateReadingProgress(
        mockUserBookId,
        mockCurrentProgress,
        mockProgressPercentage,
        mockEditionId,
        false,
        '2024-01-01',
      );

      // Verify updateBookStatus was called BEFORE creating new session
      assert.strictEqual(
        client.updateBookStatus.mock.calls.length,
        1,
        'updateBookStatus should be called before creating new session',
      );

      // Verify new session was created
      assert.strictEqual(
        client.insertUserBookRead.mock.calls.length,
        1,
        'insertUserBookRead should be called for new session',
      );
    });
  });

  describe('Integration with existing progress update flow', () => {
    it('should update status before updating progress', async () => {
      let currentStatus = 1;
      const client = new HardcoverClient(mockToken);
      const callOrder = [];

      // Mock book with Want to Read status
      client.getBookCurrentProgress = mock.fn(async () => ({
        has_progress: true,
        latest_read: {
          id: mockReadId,
          progress_pages: 10,
          edition: { id: mockEditionId, pages: 200 },
        },
        user_book: {
          id: mockUserBookId,
          status_id: currentStatus, // Want to Read
        },
      }));

      // Track call order
      client.updateBookStatus = mock.fn(async (userBookId, statusId) => {
        currentStatus = statusId;
        callOrder.push('updateBookStatus');
        return { id: userBookId, status_id: statusId };
      });

      client._shouldCreateNewReadingSession = mock.fn(() => ({
        createNew: false,
        isRegression: false,
      }));

      client._executeQuery = mock.fn(async () => {
        callOrder.push('updateProgress');
        return {
          update_user_book_read: {
            user_book_read: {
              id: mockReadId,
              progress_pages: mockCurrentProgress,
            },
          },
        };
      });

      // Execute the test
      await client.updateReadingProgress(
        mockUserBookId,
        mockCurrentProgress,
        mockProgressPercentage,
        mockEditionId,
        false,
        '2024-01-01',
      );

      // Verify status is updated before progress
      assert.deepStrictEqual(
        callOrder,
        ['updateBookStatus', 'updateProgress'],
        'Status should be updated before progress',
      );
    });
  });
});

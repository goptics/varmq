package varmq

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/goptics/varmq/internal/queues"
	"github.com/goptics/varmq/mocks"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Setup functions for each queue type
func setupBasicQueue() (*queue[string], *worker[string, iJob[string]], *queues.Queue[any]) {
	// Create a worker with a simple process function
	workerFunc := func(j iJob[string]) {
		// Simple processor that doesn't return anything
	}

	internalQueue := queues.NewQueue[any]()
	worker := newWorker(workerFunc, WithAutoRun(false))
	queue := newQueue(worker, internalQueue)

	return queue, worker, internalQueue
}

func setupResultQueue() (*resultQueue[string, int], *worker[string, iResultJob[string, int]], *queues.Queue[any]) {
	// Create a worker with a simple process function that doubles an integer
	workerFunc := func(j iResultJob[string, int]) {
		val, err := strconv.Atoi(j.Data())
		if err != nil {
			j.sendError(err)
			return
		}

		j.sendResult(val * 2)
	}

	internalQueue := queues.NewQueue[any]()
	worker := newResultWorker(workerFunc, WithAutoRun(false))
	queue := newResultQueue(worker, internalQueue)

	return queue, worker, internalQueue
}

func setupErrorQueue() (*errorQueue[string], *worker[string, iErrorJob[string]], *queues.Queue[any]) {
	// Create a worker with a simple process function that may return an error
	workerFunc := func(j iErrorJob[string]) {
		// Return error for specific input
		if j.Data() == "error" {
			j.sendError(errors.New("test error"))
		}
	}

	internalQueue := queues.NewQueue[any]()
	worker := newErrWorker(workerFunc, WithAutoRun(false))
	queue := newErrorQueue(worker, internalQueue)

	return queue, worker, internalQueue
}

// Test groups for each queue type
func TestQueues(t *testing.T) {
	t.Run("BasicQueue", func(t *testing.T) {
		t.Run("Adding job to queue", func(t *testing.T) {
			queue, _, internalQueue := setupBasicQueue()

			// Test adding a job
			job, ok := queue.Add("test-data")
			assert.True(t, ok, "Job should be added successfully")
			assert.NotNil(t, job, "Job should not be nil")
			assert.Equal(t, 1, queue.Len(), "Queue should have one pending job")
			assert.Equal(t, 1, internalQueue.Len(), "Internal Queue should have one item")
		})

		t.Run("Processing job", func(t *testing.T) {
			queue, worker, internalQueue := setupBasicQueue()

			err := worker.Start()
			assert.NoError(t, err, "Worker should start successfully")
			defer worker.Stop()

			job, _ := queue.Add("test-data")
			// Wait for job completion
			job.Wait()

			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
			assert.Equal(t, 0, internalQueue.Len(), "Internal Queue should be empty")
		})

		t.Run("Adding multiple jobs to queue", func(t *testing.T) {
			jobs := []Item[string]{
				{Data: "job1", ID: "1"},
				{Data: "job2", ID: "2"},
				{Data: "job3", ID: "3"},
			}

			queue, worker, internalQueue := setupBasicQueue()

			groupJob := queue.AddAll(jobs)
			pending := queue.Len()
			assert.Equal(t, 3, pending, "Queue should have three pending jobs")
			assert.Equal(t, pending, internalQueue.Len(), "Internal Queue should have three items")
			assert.Equal(t, pending, groupJob.NumPending(), "Group job should have three items")

			err := worker.Start()
			assert.NoError(t, err, "Worker should start successfully")
			defer worker.Stop()

			// Wait for all jobs to complete
			groupJob.Wait()

			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
			assert.Equal(t, 0, internalQueue.Len(), "Internal Queue should be empty")
			assert.Equal(t, 0, groupJob.NumPending(), "Group job should have no pending jobs")
		})
	})

	t.Run("ResultQueue", func(t *testing.T) {
		t.Run("Adding job to queue", func(t *testing.T) {
			queue, _, internalQueue := setupResultQueue()

			// Test adding a job
			job, ok := queue.Add("42")
			assert.True(t, ok, "Job should be added successfully")
			assert.NotNil(t, job, "Job should not be nil")
			assert.Equal(t, 1, queue.Len(), "Queue should have one pending job")
			assert.Equal(t, 1, internalQueue.Len(), "Internal Queue should have one item")
		})

		t.Run("Processing job with result", func(t *testing.T) {
			queue, worker, internalQueue := setupResultQueue()
			worker.Start()
			defer worker.Stop()

			job, _ := queue.Add("42")
			result, err := job.Result()

			assert.NoError(t, err, "Job should complete without error")
			assert.Equal(t, 84, result, "Result should be double the input")
			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
			assert.Equal(t, 0, internalQueue.Len(), "Internal Queue should be empty")
		})

		t.Run("Processing job with error", func(t *testing.T) {
			queue, worker, _ := setupResultQueue()
			worker.Start()
			defer worker.Stop()

			job, _ := queue.Add("invalid")
			result, err := job.Result()

			assert.Error(t, err, "Job should return an error for invalid input")
			assert.Equal(t, 0, result, "Result should be zero for error case")
		})

		t.Run("Adding multiple jobs to queue", func(t *testing.T) {
			jobs := []Item[string]{
				{Data: "1", ID: "job1"},
				{Data: "2", ID: "job2"},
				{Data: "3", ID: "job3"},
				{Data: "4", ID: "job4"},
				{Data: "5", ID: "job5"},
			}

			queue, worker, internalQueue := setupResultQueue()

			groupJob := queue.AddAll(jobs)
			pending := queue.Len()
			assert.Equal(t, 5, pending, "Queue should have five pending jobs")
			assert.Equal(t, pending, internalQueue.Len(), "Internal Queue should have five items")
			assert.Equal(t, pending, groupJob.NumPending(), "Group job should have five items")

			worker.Start()
			defer worker.Stop()

			results := groupJob.Results()

			// Collect all results
			var got []int
			for r := range results {
				got = append(got, r.Data)
			}

			// Expect one result per job
			assert.Len(t, got, len(jobs))

			// Build expected set of doubled values
			expected := make(map[int]struct{}, len(jobs))
			for _, j := range jobs {
				v, _ := strconv.Atoi(j.Data)
				expected[v*2] = struct{}{}
			}

			// Verify each output is one of the expected doubles
			for _, val := range got {
				_, ok := expected[val]
				assert.True(t, ok, "unexpected result value: %d", val)
			}

			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
			assert.Equal(t, 0, internalQueue.Len(), "Internal Queue should be empty")
			assert.Equal(t, 0, groupJob.NumPending(), "Group job should have no pending jobs")
		})
	})

	t.Run("ErrorQueue", func(t *testing.T) {

		t.Run("Adding job to queue", func(t *testing.T) {
			queue, _, internalQueue := setupErrorQueue()

			// Test adding a job
			job, ok := queue.Add("test-data")
			assert.True(t, ok, "Job should be added successfully")
			assert.NotNil(t, job, "Job should not be nil")
			assert.Equal(t, 1, queue.Len(), "Queue should have one pending job")
			assert.Equal(t, 1, internalQueue.Len(), "Internal Queue should have one item")
		})

		t.Run("Processing job with success", func(t *testing.T) {
			queue, worker, internalQueue := setupErrorQueue()
			worker.Start()
			defer worker.Stop()

			job, _ := queue.Add("success")
			err := job.Err()

			assert.NoError(t, err, "Job should complete without error")
			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
			assert.Equal(t, 0, internalQueue.Len(), "Internal Queue should be empty")
		})

		t.Run("Processing job with error", func(t *testing.T) {
			queue, worker, _ := setupErrorQueue()
			worker.Start()
			defer worker.Stop()

			job, _ := queue.Add("error")
			err := job.Err()

			assert.Error(t, err, "Job should return an error")
			assert.Equal(t, "test error", err.Error(), "Error message should match expected")
		})

		t.Run("Adding multiple jobs to queue", func(t *testing.T) {
			jobs := []Item[string]{
				{Data: "success", ID: "job1"},
				{Data: "error", ID: "job2"},
				{Data: "success", ID: "job3"},
			}

			queue, worker, internalQueue := setupErrorQueue()

			groupJob := queue.AddAll(jobs)
			pending := queue.Len()
			assert.Equal(t, 3, pending, "Queue should have three pending jobs")
			assert.Equal(t, pending, internalQueue.Len(), "Internal Queue should have three items")
			assert.Equal(t, pending, groupJob.NumPending(), "Group job should have three items")

			worker.Start()
			defer worker.Stop()

			errors := groupJob.Errs()

			// Collect all errors
			errorCount := 0
			for err := range errors {
				if err != nil {
					errorCount++
					assert.Equal(t, "test error", err.Error(), "Error message should match expected")
				}
			}

			assert.Equal(t, 1, errorCount, "Should have exactly one error")
			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
			assert.Equal(t, 0, internalQueue.Len(), "Internal Queue should be empty")
			assert.Equal(t, 0, groupJob.NumPending(), "Group job should have no pending jobs")
		})
	})

}

// Setup functions for priority queues
func setupPriorityQueue() (*priorityQueue[string], *worker[string, iJob[string]], *queues.PriorityQueue[any]) {
	// Create a worker with a simple process function
	workerFunc := func(j iJob[string]) {
		// Simple processor that doesn't return anything
	}

	internalQueue := queues.NewPriorityQueue[any]()
	worker := newWorker(workerFunc, WithAutoRun(false))
	queue := newPriorityQueue(worker, internalQueue)

	return queue, worker, internalQueue
}

func setupResultPriorityQueue() (*resultPriorityQueue[string, int], *worker[string, iResultJob[string, int]], *queues.PriorityQueue[any]) {
	// Create a worker with a simple process function that doubles an integer
	workerFunc := func(j iResultJob[string, int]) {
		val, err := strconv.Atoi(j.Data())
		if err != nil {
			j.sendError(err)
			return
		}

		j.sendResult(val * 2)
	}

	internalQueue := queues.NewPriorityQueue[any]()
	worker := newResultWorker(workerFunc, WithAutoRun(false))
	queue := newResultPriorityQueue(worker, internalQueue)

	return queue, worker, internalQueue
}

func setupErrorPriorityQueue() (*errorPriorityQueue[string], *worker[string, iErrorJob[string]], *queues.PriorityQueue[any]) {
	// Create a worker with a simple process function that may return an error
	workerFunc := func(j iErrorJob[string]) {
		// Return error for specific input
		if j.Data() == "error" {
			j.sendError(errors.New("test error"))
		}
	}

	internalQueue := queues.NewPriorityQueue[any]()
	worker := newErrWorker(workerFunc, WithAutoRun(false))
	queue := newErrorPriorityQueue(worker, internalQueue)

	return queue, worker, internalQueue
}

func TestPriorityQueues(t *testing.T) {
	// Test cases for Priority Queue
	t.Run("PriorityQueue", func(t *testing.T) {
		t.Run("Adding job to queue with priority", func(t *testing.T) {
			queue, _, internalQueue := setupPriorityQueue()

			// Test adding jobs with different priorities
			job1, ok := queue.Add("high-priority", 1)
			assert.True(t, ok, "Job should be added successfully")
			assert.NotNil(t, job1, "Job should not be nil")

			_, ok = queue.Add("medium-priority", 5)
			assert.True(t, ok, "Job should be added successfully")
			_, ok = queue.Add("low-priority", 10)
			assert.True(t, ok, "Job should be added successfully")

			assert.Equal(t, 3, queue.Len(), "Queue should have three pending jobs")
			assert.Equal(t, 3, internalQueue.Len(), "Internal Queue should have three items")
		})

		t.Run("Processing jobs with priority order", func(t *testing.T) {
			queue, worker, _ := setupPriorityQueue()

			worker.Start()
			defer worker.Stop()

			// Add jobs with different priorities (lower number = higher priority)
			job1, _ := queue.Add("high-priority", 1)
			job2, _ := queue.Add("medium-priority", 5)
			job3, _ := queue.Add("low-priority", 10)

			// Wait for all jobs to complete
			job1.Wait()
			job2.Wait()
			job3.Wait()

			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
		})

		t.Run("Adding multiple jobs with priorities", func(t *testing.T) {
			jobs := []Item[string]{
				{Data: "high", ID: "job1", Priority: 1},
				{Data: "medium", ID: "job2", Priority: 5},
				{Data: "low", ID: "job3", Priority: 10},
			}

			queue, worker, internalQueue := setupPriorityQueue()

			groupJob := queue.AddAll(jobs)
			pending := queue.Len()
			assert.Equal(t, 3, pending, "Queue should have three pending jobs")
			assert.Equal(t, pending, internalQueue.Len(), "Internal Queue should have three items")
			assert.Equal(t, pending, groupJob.NumPending(), "Group job should have three items")

			worker.Start()
			defer worker.Stop()

			// Wait for all jobs to complete
			groupJob.Wait()

			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
			assert.Equal(t, 0, internalQueue.Len(), "Internal Queue should be empty")
			assert.Equal(t, 0, groupJob.NumPending(), "Group job should have no pending jobs")
		})
	})

	t.Run("ResultPriorityQueue", func(t *testing.T) {

		t.Run("Adding job to queue with priority", func(t *testing.T) {
			queue, _, internalQueue := setupResultPriorityQueue()

			// Test adding jobs with different priorities
			job1, ok := queue.Add("42", 1) // high priority
			assert.True(t, ok, "Job should be added successfully")
			assert.NotNil(t, job1, "Job should not be nil")

			_, ok = queue.Add("30", 5) // medium priority
			assert.True(t, ok, "Job should be added successfully")

			_, ok = queue.Add("10", 10) // low priority
			assert.True(t, ok, "Job should be added successfully")

			assert.Equal(t, 3, queue.Len(), "Queue should have three pending jobs")
			assert.Equal(t, 3, internalQueue.Len(), "Internal Queue should have three items")
		})

		t.Run("Processing job with result and priority", func(t *testing.T) {
			queue, worker, _ := setupResultPriorityQueue()

			worker.Start()
			defer worker.Stop()

			// Add jobs with different priorities (lower number = higher priority)
			job1, _ := queue.Add("42", 1)  // high priority
			job2, _ := queue.Add("30", 5)  // medium priority
			job3, _ := queue.Add("10", 10) // low priority

			// Check results in order of priority
			result1, err := job1.Result()
			assert.NoError(t, err, "High priority job should complete without error")
			assert.Equal(t, 84, result1, "Result should be double the input")

			result2, err := job2.Result()
			assert.NoError(t, err, "Medium priority job should complete without error")
			assert.Equal(t, 60, result2, "Result should be double the input")

			result3, err := job3.Result()
			assert.NoError(t, err, "Low priority job should complete without error")
			assert.Equal(t, 20, result3, "Result should be double the input")
		})

		t.Run("Processing job with error", func(t *testing.T) {
			queue, worker, _ := setupResultPriorityQueue()

			worker.Start()
			defer worker.Stop()

			job, _ := queue.Add("invalid", 1)
			result, err := job.Result()

			assert.Error(t, err, "Job should return an error for invalid input")
			assert.Equal(t, 0, result, "Result should be zero for error case")
		})

		t.Run("Adding multiple jobs with priorities", func(t *testing.T) {
			jobs := []Item[string]{
				{Data: "5", ID: "job1", Priority: 1},   // high priority
				{Data: "10", ID: "job2", Priority: 5},  // medium priority
				{Data: "15", ID: "job3", Priority: 10}, // low priority
			}

			queue, worker, internalQueue := setupResultPriorityQueue()

			groupJob := queue.AddAll(jobs)
			pending := queue.Len()
			assert.Equal(t, 3, pending, "Queue should have three pending jobs")
			assert.Equal(t, pending, internalQueue.Len(), "Internal Queue should have three items")
			assert.Equal(t, pending, groupJob.NumPending(), "Group job should have three items")

			worker.Start()
			defer worker.Stop()

			results := groupJob.Results()

			// Collect all results
			var got []int
			for result := range results {
				got = append(got, result.Data)
			}

			// We can't guarantee the order of results in the channel,
			// but we can check that all expected values are there
			expected := []int{10, 20, 30}
			assert.ElementsMatch(t, expected, got, "Results should match expected values")
			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
			assert.Equal(t, 0, internalQueue.Len(), "Internal Queue should be empty")
			assert.Equal(t, 0, groupJob.NumPending(), "Group job should have no pending jobs")
		})
	})

	t.Run("ErrorPriorityQueue", func(t *testing.T) {
		t.Run("Adding job to queue with priority", func(t *testing.T) {
			queue, _, internalQueue := setupErrorPriorityQueue()

			// Test adding jobs with different priorities
			job1, ok := queue.Add("success", 1) // high priority
			assert.True(t, ok, "Job should be added successfully")
			assert.NotNil(t, job1, "Job should not be nil")

			_, ok = queue.Add("error", 5) // medium priority
			assert.True(t, ok, "Job should be added successfully")

			_, ok = queue.Add("success", 10) // low priority
			assert.True(t, ok, "Job should be added successfully")

			assert.Equal(t, 3, queue.Len(), "Queue should have three pending jobs")
			assert.Equal(t, 3, internalQueue.Len(), "Internal Queue should have three items")
		})

		t.Run("Processing successful job", func(t *testing.T) {
			queue, worker, _ := setupErrorPriorityQueue()

			worker.Start()
			defer worker.Stop()

			job, _ := queue.Add("success", 1)
			err := job.Err()

			assert.NoError(t, err, "Job should complete without error")
		})

		t.Run("Processing job with error", func(t *testing.T) {
			queue, worker, _ := setupErrorPriorityQueue()

			worker.Start()
			defer worker.Stop()

			job, _ := queue.Add("error", 1)
			err := job.Err()

			assert.Error(t, err, "Job should return an error")
			assert.Equal(t, "test error", err.Error(), "Error message should match expected")
		})

		t.Run("Adding multiple jobs with priorities", func(t *testing.T) {
			jobs := []Item[string]{
				{Data: "success", ID: "job1", Priority: 1},  // high priority
				{Data: "error", ID: "job2", Priority: 5},    // medium priority
				{Data: "success", ID: "job3", Priority: 10}, // low priority
			}

			queue, worker, internalQueue := setupErrorPriorityQueue()

			groupJob := queue.AddAll(jobs)
			pending := queue.Len()
			assert.Equal(t, 3, pending, "Queue should have three pending jobs")
			assert.Equal(t, pending, internalQueue.Len(), "Internal Queue should have three items")
			assert.Equal(t, pending, groupJob.NumPending(), "Group job should have three items")

			worker.Start()
			defer worker.Stop()

			errors := groupJob.Errs()

			// Collect all errors
			errorCount := 0
			for err := range errors {
				if err != nil {
					errorCount++
					assert.Equal(t, "test error", err.Error(), "Error message should match expected")
				}
			}

			assert.Equal(t, 1, errorCount, "Should have exactly one error")
			assert.Equal(t, 0, queue.Len(), "Queue should have no pending jobs")
			assert.Equal(t, 0, internalQueue.Len(), "Internal Queue should be empty")
			assert.Equal(t, 0, groupJob.NumPending(), "Group job should have no pending jobs")
		})
	})
}

func TestExternalQueue(t *testing.T) {
	t.Run("Purge", func(t *testing.T) {
		queue, _, internalQueue := setupBasicQueue()
		assert := assert.New(t)

		// Add several jobs
		for i := range 5 {
			queue.Add("test-data-" + strconv.Itoa(i))
		}
		assert.LessOrEqual(queue.Len(), 5, "Queue should have five pending jobs")

		// Purge the queue
		queue.Purge()

		// After purging, should have no pending jobs
		assert.Equal(0, queue.Len(), "Queue should have no pending jobs after Purge")
		assert.Equal(0, internalQueue.Len(), "Internal queue should be empty after Purge")
	})

	t.Run("Close", func(t *testing.T) {
		queue, worker, _ := setupBasicQueue()
		assert := assert.New(t)

		worker.Start()
		defer worker.Stop()

		// Add several jobs
		for i := range 5 {
			queue.Add("test-data-" + strconv.Itoa(i))
		}
		assert.LessOrEqual(queue.Len(), 5, "Queue should have at most five pending jobs")

		// Close the queue
		err := queue.Close()
		assert.NoError(err, "Close should not return an error")

		_, ok := queue.Add("test-data-6")
		assert.False(ok, "Add should fail after Close")

		worker.Wait()
		assert.Equal(0, queue.Len(), "worker should process all pending jobs after close")
	})
}

func TestQueueCapacity(t *testing.T) {
	t.Run("BasicQueue", func(t *testing.T) {
		t.Run("Add returns false when at capacity", func(t *testing.T) {
			workerFunc := func(j iJob[string]) {}
			internalQueue := queues.NewQueue[any]()
			worker := newWorker(workerFunc, WithAutoRun(false))
			queue := newQueue(worker, internalQueue, WithQueueCapacity(2))

			_, ok1 := queue.Add("item-1")
			assert.True(t, ok1, "First item should be added successfully")

			_, ok2 := queue.Add("item-2")
			assert.True(t, ok2, "Second item should be added successfully")

			_, ok3 := queue.Add("item-3")
			assert.False(t, ok3, "Third item should fail when queue is at capacity")

			assert.Equal(t, 2, queue.Len(), "Queue should have exactly 2 pending items")
		})

		t.Run("AddAll skips items beyond capacity", func(t *testing.T) {
			workerFunc := func(j iJob[string]) {}
			internalQueue := queues.NewQueue[any]()
			worker := newWorker(workerFunc, WithAutoRun(false))

			queue := newQueue(worker, internalQueue, WithQueueCapacity(2))

			items := []Item[string]{
				{Data: "item-1", ID: "1"},
				{Data: "item-2", ID: "2"},
				{Data: "item-3", ID: "3"},
				{Data: "item-4", ID: "4"},
			}

			queue.AddAll(items)
			assert.Equal(t, 2, queue.Len(), "Queue should only accept up to capacity")
		})

		t.Run("Zero capacity means unlimited", func(t *testing.T) {
			workerFunc := func(j iJob[string]) {}
			internalQueue := queues.NewQueue[any]()
			worker := newWorker(workerFunc, WithAutoRun(false))
			queue := newQueue(worker, internalQueue, WithQueueCapacity(0))

			for i := range 100 {
				_, ok := queue.Add("item-" + strconv.Itoa(i))
				assert.True(t, ok, "Items should be added without limit")
			}
			assert.Equal(t, 100, queue.Len())
		})

		t.Run("No capacity config means unlimited", func(t *testing.T) {
			queue, _, _ := setupBasicQueue()

			for i := range 100 {
				_, ok := queue.Add("item-" + strconv.Itoa(i))
				assert.True(t, ok, "Items should be added without limit")
			}
			assert.Equal(t, 100, queue.Len())
		})

		t.Run("IsFull returns correct state", func(t *testing.T) {
			workerFunc := func(j iJob[string]) {}
			internalQueue := queues.NewQueue[any]()
			worker := newWorker(workerFunc, WithAutoRun(false))
			queue := newQueue(worker, internalQueue, WithQueueCapacity(2))

			assert.False(t, queue.IsFull(), "Empty queue should not be full")

			queue.Add("item-1")
			assert.False(t, queue.IsFull(), "Queue with 1/2 items should not be full")

			queue.Add("item-2")
			assert.True(t, queue.IsFull(), "Queue at capacity should be full")
		})

		t.Run("IsFull returns false with no capacity", func(t *testing.T) {
			queue, _, _ := setupBasicQueue()

			for i := range 100 {
				queue.Add("item-" + strconv.Itoa(i))
			}
			assert.False(t, queue.IsFull(), "Queue with no capacity should never be full")
		})
	})

	t.Run("PriorityQueue", func(t *testing.T) {
		t.Run("Add returns false when at capacity", func(t *testing.T) {
			workerFunc := func(j iJob[string]) {}
			internalQueue := queues.NewPriorityQueue[any]()
			worker := newWorker(workerFunc, WithAutoRun(false))
			queue := newPriorityQueue(worker, internalQueue, WithQueueCapacity(2))

			_, ok1 := queue.Add("high", 1)
			assert.True(t, ok1, "First item should be added successfully")

			_, ok2 := queue.Add("medium", 5)
			assert.True(t, ok2, "Second item should be added successfully")

			_, ok3 := queue.Add("low", 10)
			assert.False(t, ok3, "Third item should fail when queue is at capacity")

			assert.Equal(t, 2, queue.Len(), "Queue should have exactly 2 pending items")
		})

		t.Run("AddAll skips items beyond capacity", func(t *testing.T) {
			workerFunc := func(j iJob[string]) {}
			internalQueue := queues.NewPriorityQueue[any]()
			worker := newWorker(workerFunc, WithAutoRun(false))
			queue := newPriorityQueue(worker, internalQueue, WithQueueCapacity(2))

			items := []Item[string]{
				{Data: "high", ID: "1", Priority: 1},
				{Data: "medium", ID: "2", Priority: 5},
				{Data: "low", ID: "3", Priority: 10},
			}

			queue.AddAll(items)
			assert.Equal(t, 2, queue.Len(), "Queue should only accept up to capacity")
		})
	})

	t.Run("ResultQueue", func(t *testing.T) {
		t.Run("Add returns false when at capacity", func(t *testing.T) {
			workerFunc := func(j iResultJob[string, int]) {}
			internalQueue := queues.NewQueue[any]()
			worker := newResultWorker(workerFunc, WithAutoRun(false))
			queue := newResultQueue(worker, internalQueue, WithQueueCapacity(2))

			_, ok1 := queue.Add("item-1")
			assert.True(t, ok1, "First item should be added successfully")

			_, ok2 := queue.Add("item-2")
			assert.True(t, ok2, "Second item should be added successfully")

			_, ok3 := queue.Add("item-3")
			assert.False(t, ok3, "Third item should fail when queue is at capacity")

			assert.Equal(t, 2, queue.Len(), "Queue should have exactly 2 pending items")
		})

		t.Run("AddAll skips items beyond capacity", func(t *testing.T) {
			workerFunc := func(j iResultJob[string, int]) {}
			internalQueue := queues.NewQueue[any]()
			worker := newResultWorker(workerFunc, WithAutoRun(false))
			queue := newResultQueue(worker, internalQueue, WithQueueCapacity(2))

			items := []Item[string]{
				{Data: "item-1", ID: "1"},
				{Data: "item-2", ID: "2"},
				{Data: "item-3", ID: "3"},
				{Data: "item-4", ID: "4"},
			}

			queue.AddAll(items)
			assert.Equal(t, 2, queue.Len(), "Queue should only accept up to capacity")
		})
	})

	t.Run("ErrorQueue", func(t *testing.T) {
		t.Run("Add returns false when at capacity", func(t *testing.T) {
			workerFunc := func(j iErrorJob[string]) {}
			internalQueue := queues.NewQueue[any]()
			worker := newErrWorker(workerFunc, WithAutoRun(false))
			queue := newErrorQueue(worker, internalQueue, WithQueueCapacity(2))

			_, ok1 := queue.Add("item-1")
			assert.True(t, ok1, "First item should be added successfully")

			_, ok2 := queue.Add("item-2")
			assert.True(t, ok2, "Second item should be added successfully")

			_, ok3 := queue.Add("item-3")
			assert.False(t, ok3, "Third item should fail when queue is at capacity")

			assert.Equal(t, 2, queue.Len(), "Queue should have exactly 2 pending items")
		})

		t.Run("AddAll skips items beyond capacity", func(t *testing.T) {
			workerFunc := func(j iErrorJob[string]) {}
			internalQueue := queues.NewQueue[any]()
			worker := newErrWorker(workerFunc, WithAutoRun(false))
			queue := newErrorQueue(worker, internalQueue, WithQueueCapacity(2))

			items := []Item[string]{
				{Data: "item-1", ID: "1"},
				{Data: "item-2", ID: "2"},
				{Data: "item-3", ID: "3"},
				{Data: "item-4", ID: "4"},
			}

			queue.AddAll(items)
			assert.Equal(t, 2, queue.Len(), "Queue should only accept up to capacity")
		})
	})

	t.Run("ResultPriorityQueue", func(t *testing.T) {
		t.Run("Add returns false when at capacity", func(t *testing.T) {
			workerFunc := func(j iResultJob[string, int]) {}
			internalQueue := queues.NewPriorityQueue[any]()
			worker := newResultWorker(workerFunc, WithAutoRun(false))
			queue := newResultPriorityQueue(worker, internalQueue, WithQueueCapacity(2))

			_, ok1 := queue.Add("high", 1)
			assert.True(t, ok1, "First item should be added successfully")

			_, ok2 := queue.Add("medium", 5)
			assert.True(t, ok2, "Second item should be added successfully")

			_, ok3 := queue.Add("low", 10)
			assert.False(t, ok3, "Third item should fail when queue is at capacity")

			assert.Equal(t, 2, queue.Len(), "Queue should have exactly 2 pending items")
		})

		t.Run("AddAll skips items beyond capacity", func(t *testing.T) {
			workerFunc := func(j iResultJob[string, int]) {}
			internalQueue := queues.NewPriorityQueue[any]()
			worker := newResultWorker(workerFunc, WithAutoRun(false))
			queue := newResultPriorityQueue(worker, internalQueue, WithQueueCapacity(2))

			items := []Item[string]{
				{Data: "high", ID: "1", Priority: 1},
				{Data: "medium", ID: "2", Priority: 5},
				{Data: "low", ID: "3", Priority: 10},
			}

			queue.AddAll(items)
			assert.Equal(t, 2, queue.Len(), "Queue should only accept up to capacity")
		})
	})

	t.Run("ErrorPriorityQueue", func(t *testing.T) {
		t.Run("Add returns false when at capacity", func(t *testing.T) {
			workerFunc := func(j iErrorJob[string]) {}
			internalQueue := queues.NewPriorityQueue[any]()
			worker := newErrWorker(workerFunc, WithAutoRun(false))
			queue := newErrorPriorityQueue(worker, internalQueue, WithQueueCapacity(2))

			_, ok1 := queue.Add("high", 1)
			assert.True(t, ok1, "First item should be added successfully")

			_, ok2 := queue.Add("medium", 5)
			assert.True(t, ok2, "Second item should be added successfully")

			_, ok3 := queue.Add("low", 10)
			assert.False(t, ok3, "Third item should fail when queue is at capacity")

			assert.Equal(t, 2, queue.Len(), "Queue should have exactly 2 pending items")
		})

		t.Run("AddAll skips items beyond capacity", func(t *testing.T) {
			workerFunc := func(j iErrorJob[string]) {}
			internalQueue := queues.NewPriorityQueue[any]()
			worker := newErrWorker(workerFunc, WithAutoRun(false))
			queue := newErrorPriorityQueue(worker, internalQueue, WithQueueCapacity(2))

			items := []Item[string]{
				{Data: "high", ID: "1", Priority: 1},
				{Data: "medium", ID: "2", Priority: 5},
				{Data: "low", ID: "3", Priority: 10},
			}

			queue.AddAll(items)
			assert.Equal(t, 2, queue.Len(), "Queue should only accept up to capacity")
		})
	})
}

// A job added while Purge runs is either closed by it or left in the queue,
// never removed unclosed: a final Purge must leave every job closed (#130).
func TestPurgeClosesJobsAddedDuringPurge(t *testing.T) {
	w := NewWorker(func(Job[int]) {}, WithAutoRun(false))
	fifo, prio := w.BindQueue(), w.BindPriorityQueue()

	for name, q := range map[string]struct {
		add   func() (EnqueuedJob, bool)
		purge func()
	}{
		"queue":    {func() (EnqueuedJob, bool) { return fifo.Add(1) }, fifo.Purge},
		"priority": {func() (EnqueuedJob, bool) { return prio.Add(1, 0) }, prio.Purge},
	} {
		t.Run(name, func(t *testing.T) {
			var mu sync.Mutex
			var jobs []EnqueuedJob
			stop := make(chan struct{})
			var wg sync.WaitGroup
			for range 4 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for {
						select {
						case <-stop:
							return
						default:
						}
						if j, ok := q.add(); ok {
							mu.Lock()
							jobs = append(jobs, j)
							mu.Unlock()
						}
					}
				}()
			}
			for end := time.Now().Add(100 * time.Millisecond); time.Now().Before(end); {
				q.purge()
			}
			close(stop)
			wg.Wait()
			q.purge()

			open := 0
			for _, j := range jobs {
				if !j.IsClosed() {
					open++
				}
			}
			require.Zero(t, open, "%d of %d jobs were removed by Purge without being closed", open, len(jobs))
		})
	}
}

// Storage without IPurgeValuesQueue takes the Values-then-Purge path, which
// still closes every job it removes.
func TestPurgeWithoutPurgeValuesClosesJobs(t *testing.T) {
	// struct{ IQueue } hides PurgeValues, as custom storage would.
	storage := struct{ IQueue }{queues.NewQueue[any]()}
	_, ok := any(storage).(IPurgeValuesQueue)
	require.False(t, ok, "storage must not implement IPurgeValuesQueue")

	q := NewWorker(func(Job[int]) {}, WithAutoRun(false)).WithQueue(storage)
	jobs := make([]EnqueuedJob, 3)
	for i := range jobs {
		j, ok := q.Add(i)
		require.True(t, ok)
		jobs[i] = j
	}

	q.Purge()

	require.Zero(t, q.Len())
	for i, j := range jobs {
		require.True(t, j.IsClosed(), "job %d was not closed by Purge", i)
	}
}

// With a worker dequeuing while Purge removes, each job either runs once or
// is closed unrun, and every Wait returns; with ids too, as Purge frees them.
func TestPurgeWithRunningWorkerRunsOrClosesEachJob(t *testing.T) {
	for _, withID := range []bool{false, true} {
		t.Run("withID="+strconv.FormatBool(withID), func(t *testing.T) {
			var mu sync.Mutex
			runs := map[int]int{}
			w := NewWorker(func(j Job[int]) {
				mu.Lock()
				runs[j.Data()]++
				mu.Unlock()
			}, 4)
			defer w.Stop()
			q := w.BindQueue()

			var jobsMu sync.Mutex
			var jobs []EnqueuedJob
			stop := make(chan struct{})
			var wg sync.WaitGroup
			for p := range 4 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for i := 0; ; i++ {
						select {
						case <-stop:
							return
						default:
						}
						var cfg []JobConfigFunc
						if withID {
							cfg = append(cfg, WithJobId(strconv.Itoa(p)+":"+strconv.Itoa(i%64)))
						}
						if j, ok := q.Add(p*1_000_000_000+i, cfg...); ok {
							jobsMu.Lock()
							jobs = append(jobs, j)
							jobsMu.Unlock()
						}
					}
				}()
			}
			for end := time.Now().Add(150 * time.Millisecond); time.Now().Before(end); {
				q.Purge()
			}
			close(stop)
			wg.Wait()
			q.Purge()

			done := make(chan struct{})
			go func() {
				for _, j := range jobs {
					j.Wait()
				}
				close(done)
			}()
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("a job's Wait did not return after Purge")
			}

			w.Wait()
			mu.Lock()
			defer mu.Unlock()
			for data, n := range runs {
				require.Equal(t, 1, n, "job %d ran %d times", data, n)
			}
		})
	}
}

// Purge must also reach jobs a worker already took into its batch but has not
// started: with concurrency 1 and 40 jobs, one runs, 31 wait in the batch
// buffer and 8 stay in storage. A worker only batches once its jobs have
// measured cheap, so the measurement is seeded.
func TestPurgeCancelsBatchedJobs(t *testing.T) {
	waitDone := func(t *testing.T, w Worker) {
		t.Helper()
		done := make(chan struct{})
		go func() { w.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("Wait did not return after Purge")
		}
	}

	t.Run("queue", func(t *testing.T) {
		var ran atomic.Int32
		started, release := make(chan struct{}, 1), make(chan struct{})
		w := NewWorker(func(j Job[int]) {
			ran.Add(1)
			started <- struct{}{}
			<-release
		}, WithConcurrency(1), WithAutoRun(false))
		w.(*workerBinder[int]).jobNanos.Store(1) // measured: cheap jobs batch
		q := w.BindQueue()

		jobs := make([]EnqueuedJob, 40)
		for i := range jobs {
			j, ok := q.Add(i)
			require.True(t, ok)
			jobs[i] = j
		}

		require.NoError(t, w.Start())
		<-started
		require.Equal(t, "Processing", jobs[0].Status())
		require.Equal(t, "Queued", jobs[1].Status(), "second job waits in the batch buffer")

		q.Purge()
		close(release)
		waitDone(t, w)

		assert.Equal(t, int32(1), ran.Load(), "only the job already running may run")
		for i, j := range jobs[1:] {
			j.Wait() // returns once closed
			assert.Equal(t, "Closed", j.Status(), "job %d", i+1)
		}
		assert.Equal(t, 0, w.NumPending())
		assert.Equal(t, 0, w.NumProcessing())

		// The queue still works after a Purge.
		j, ok := q.Add(99)
		require.True(t, ok)
		<-started
		j.Wait()
		assert.Equal(t, int32(2), ran.Load())
	})

	t.Run("topic", func(t *testing.T) {
		var ran atomic.Int32
		started, release := make(chan struct{}, 1), make(chan struct{})
		w := NewWorker(func(j Job[int]) {
			ran.Add(1)
			started <- struct{}{}
			<-release
		}, WithConcurrency(1), WithAutoRun(false))
		w.(*workerBinder[int]).jobNanos.Store(1) // measured: cheap jobs batch
		topic := NewTopic[int]()
		sub := w.WithTopic(topic)

		for i := range 40 {
			require.True(t, topic.Publish(i))
		}

		require.NoError(t, w.Start())
		<-started
		require.Equal(t, 39, w.NumPending())

		sub.Purge()
		close(release)
		waitDone(t, w)

		assert.Equal(t, int32(1), ran.Load(), "only the job already running may run")
		assert.Equal(t, 0, w.NumPending())
	})
}

// AddAll calls the worker's id generator only for items without an ID, so a
// stateful generator numbers the unnamed items densely. Pinned here because
// it differs from Add with WithJobId, which still consumes a generated id.
func TestAddAllIdGeneratorCadence(t *testing.T) {
	var next atomic.Int32
	var mu sync.Mutex
	var ids []string

	w := NewWorker(func(j Job[string]) {
		mu.Lock()
		ids = append(ids, j.ID())
		mu.Unlock()
	}, WithJobIdGenerator(func() string {
		return "n" + strconv.Itoa(int(next.Add(1)))
	}))
	defer w.StopAndWait()

	w.BindQueue().AddAll([]Item[string]{
		{ID: "a", Data: "x"},
		{Data: "x"},
		{ID: "b", Data: "x"},
		{Data: "x"},
	}).Wait()

	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, []string{"g:a", "g:n1", "g:b", "g:n2"}, ids)
	assert.Equal(t, int32(2), next.Load(), "generator runs once per unnamed item")
}

// Stop and Pause must not run the jobs a worker holds in its batch but has
// not started: the worker parks them, still Queued and counted by NumPending
// (not by the queue's Len, which counts storage), and hands them out first,
// in order, after a Restart or Resume. A worker only batches once its jobs
// have measured cheap, so the measurement is seeded.
func TestStopAndPauseParkBatchedJobs(t *testing.T) {
	type fixture struct {
		w       IWorkerBinder[int]
		started chan struct{}
		release chan struct{}
		order   func() []int
	}
	newFixture := func(t *testing.T) fixture {
		t.Helper()
		var mu sync.Mutex
		var order []int
		started, release := make(chan struct{}, 1), make(chan struct{})
		w := NewWorker(func(j Job[int]) {
			mu.Lock()
			order = append(order, j.Data())
			first := len(order) == 1
			mu.Unlock()
			if first {
				started <- struct{}{}
				<-release
			}
		}, WithConcurrency(1), WithAutoRun(false))
		w.(*workerBinder[int]).jobNanos.Store(1) // measured: cheap jobs batch
		return fixture{w, started, release, func() []int {
			mu.Lock()
			defer mu.Unlock()
			return append([]int(nil), order...)
		}}
	}
	seq := func(n int) []int {
		s := make([]int, n)
		for i := range s {
			s[i] = i
		}
		return s
	}
	addAll := func(t *testing.T, q Queue[int], n int) []EnqueuedJob {
		t.Helper()
		jobs := make([]EnqueuedJob, n)
		for i := range jobs {
			j, ok := q.Add(i)
			require.True(t, ok)
			jobs[i] = j
		}
		return jobs
	}

	t.Run("Stop, then Restart runs the rest in order", func(t *testing.T) {
		f := newFixture(t)
		q := f.w.BindQueue()
		jobs := addAll(t, q, 40)
		require.NoError(t, f.w.Start())
		<-f.started
		require.Equal(t, 8, q.Len(), "31 wait in the batch, 8 in storage")

		// Hold the running job a while: its cost must be measured over it
		// alone, not spread over the 31 jobs parked.
		heldFrom := time.Now()
		require.NoError(t, f.w.Stop())
		time.Sleep(20 * time.Millisecond)
		held := time.Since(heldFrom)
		close(f.release)
		f.w.WaitUntilStopped()

		assert.Equal(t, []int{0}, f.order(), "only the job already running ran")
		assert.Equal(t, 8, q.Len(), "storage untouched: the batch is parked on the worker")
		assert.Equal(t, 39, f.w.NumPending(), "parked jobs count as pending")
		assert.Equal(t, uint64(1), f.w.Metrics().Completed())
		for i, j := range jobs[1:] {
			assert.Equal(t, "Queued", j.Status(), "job %d", i+1)
		}
		assert.GreaterOrEqual(t, f.w.(*workerBinder[int]).jobNanos.Load(), int64(held),
			"job cost measured over the one job that ran, not the whole batch")

		require.NoError(t, f.w.Start())
		f.w.Wait()
		assert.Equal(t, seq(40), f.order(), "parked jobs first, then storage, in queue order")
		assert.Equal(t, 0, q.Len())
		assert.Equal(t, 0, f.w.NumPending())
		f.w.Stop()
	})

	t.Run("Pause, then Resume runs the rest in order", func(t *testing.T) {
		f := newFixture(t)
		q := f.w.BindQueue()
		addAll(t, q, 40)
		require.NoError(t, f.w.Start())
		<-f.started

		require.NoError(t, f.w.Pause())
		close(f.release)
		f.w.WaitUntilPaused()

		assert.Equal(t, []int{0}, f.order(), "only the job already running ran")
		assert.Equal(t, 8, q.Len())
		assert.Equal(t, 39, f.w.NumPending())
		assert.Equal(t, 0, f.w.NumProcessing())

		require.NoError(t, f.w.Resume())
		f.w.Wait()
		assert.Equal(t, seq(40), f.order(), "the rest ran in queue order")
		f.w.Stop()
	})

	t.Run("topic: Stop parks the jobs, Restart runs them in publish order", func(t *testing.T) {
		f := newFixture(t)
		topic := NewTopic[int]()
		sub := f.w.WithTopic(topic)
		for i := range 40 {
			require.True(t, topic.Publish(i))
		}
		require.NoError(t, f.w.Start())
		<-f.started
		require.Equal(t, 8, sub.Len())

		require.NoError(t, f.w.Stop())
		close(f.release)
		f.w.WaitUntilStopped()

		assert.Equal(t, []int{0}, f.order())
		assert.Equal(t, 8, sub.Len())
		assert.Equal(t, 39, f.w.NumPending())

		require.NoError(t, f.w.Start())
		f.w.Wait()
		assert.Equal(t, seq(40), f.order(), "the rest ran in publish order")
		f.w.Stop()
	})

	t.Run("Purge before the stop closes the batch instead of parking it", func(t *testing.T) {
		f := newFixture(t)
		q := f.w.BindQueue()
		addAll(t, q, 40)
		require.NoError(t, f.w.Start())
		<-f.started

		q.Purge() // bumps the generation: the batch is stale
		require.NoError(t, f.w.Stop())
		close(f.release)
		f.w.WaitUntilStopped()

		assert.Equal(t, []int{0}, f.order())
		assert.Equal(t, 0, q.Len())
		assert.Equal(t, 0, f.w.NumPending(), "nothing parked")
	})

	t.Run("Purge while paused closes the parked jobs at once", func(t *testing.T) {
		f := newFixture(t)
		q := f.w.BindQueue()
		jobs := addAll(t, q, 40)
		require.NoError(t, f.w.Start())
		<-f.started

		require.NoError(t, f.w.Pause())
		close(f.release)
		f.w.WaitUntilPaused()
		require.Equal(t, 39, f.w.NumPending())

		q.Purge()

		done := make(chan struct{})
		go func() {
			for _, j := range jobs[1:] {
				j.Wait()
			}
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("parked jobs were not closed by Purge while paused")
		}
		for i, j := range jobs[1:] {
			assert.Equal(t, "Closed", j.Status(), "job %d", i+1)
		}
		assert.Equal(t, 0, f.w.NumPending())

		require.NoError(t, f.w.Resume())
		f.w.Wait()
		assert.Equal(t, []int{0}, f.order(), "nothing purged ran after Resume")
		f.w.Stop()
	})
}

// Batches parked by several workers at one Stop go back out in the order
// they were dispatched, whatever order the workers parked them in.
func TestParkedBatchesKeepDispatchOrder(t *testing.T) {
	var mu sync.Mutex
	ran := map[int]int{}
	started, gate := make(chan struct{}, 4), make(chan struct{})
	w := NewWorker(func(j Job[int]) {
		mu.Lock()
		ran[j.Data()]++
		mu.Unlock()
		select {
		case started <- struct{}{}:
		default:
		}
		<-gate
	}, WithConcurrency(4), WithAutoRun(false))
	inner := w.(*workerBinder[int])
	// Cheap enough to batch, slow enough that a goroutine per share is worth
	// spawning: four workers each take a batch.
	inner.jobNanos.Store(1_000)
	q := w.BindQueue()
	for i := range 120 {
		_, ok := q.Add(i)
		require.True(t, ok)
	}

	require.NoError(t, w.Start())
	for range 4 {
		<-started
	}
	require.NoError(t, w.Stop())
	close(gate)
	w.WaitUntilStopped()

	inner.parkMx.Lock()
	batches := len(inner.parked)
	inner.parkMx.Unlock()
	require.GreaterOrEqual(t, batches, 2, "several workers parked a batch")

	// Drain the way the event loop would, while stopped: the order it hands
	// parked jobs out in.
	var drained []int
	buf := make([]iJob[int], maxBatch)
	for {
		n, _ := inner.unpark(buf)
		if n == 0 {
			break
		}
		for _, j := range buf[:n] {
			drained = append(drained, j.Data())
		}
	}
	assert.True(t, slices.IsSorted(drained), "parked jobs come back in dispatch order: %v", drained)
	mu.Lock()
	assert.Equal(t, 120, len(ran)+len(drained)+q.Len(), "every job ran, was parked or is in storage")
	mu.Unlock()
}

// A queue bound to several workers shares one Purge state: a Purge through
// any handle closes the jobs another worker parked.
func TestPurgeReachesJobsParkedByAnotherWorker(t *testing.T) {
	started, release := make(chan struct{}, 1), make(chan struct{})
	var first atomic.Bool
	b := NewWorker(func(j Job[int]) {
		if first.CompareAndSwap(false, true) {
			started <- struct{}{}
			<-release
		}
	}, WithConcurrency(1), WithAutoRun(false))
	b.(*workerBinder[int]).jobNanos.Store(1) // measured: cheap jobs batch
	a := NewWorker(func(j Job[int]) {}, WithAutoRun(false))

	store := queues.NewQueue[any]()
	qa, qb := a.WithQueue(store), b.WithQueue(store)
	jobs := make([]EnqueuedJob, 40)
	for i := range jobs {
		j, ok := qb.Add(i)
		require.True(t, ok)
		jobs[i] = j
	}

	require.NoError(t, b.Start())
	<-started
	require.NoError(t, b.Pause())
	close(release)
	b.WaitUntilPaused()
	require.Equal(t, 39, b.NumPending(), "31 parked on b, 8 in storage")

	qa.Purge() // through the other worker's handle

	for i, j := range jobs[1:] {
		done := make(chan struct{})
		go func() { j.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("job %d was not closed by a Purge through another handle", i+1)
		}
		assert.Equal(t, "Closed", j.Status(), "job %d", i+1)
	}
	assert.Equal(t, 0, b.NumPending())
	b.Stop()
}

// The rest of Purge on parked jobs: through a topic subscription, while
// stopped, and what an Unsubscribe leaves.
func TestParkedJobsPurgeAndUnsubscribe(t *testing.T) {
	type fixture struct {
		w       IWorkerBinder[int]
		started chan struct{}
		release chan struct{}
		ran     *atomic.Int32
	}
	newFixture := func() fixture {
		var ran atomic.Int32
		started, release := make(chan struct{}, 1), make(chan struct{})
		w := NewWorker(func(j Job[int]) {
			if ran.Add(1) == 1 {
				started <- struct{}{}
				<-release
			}
		}, WithConcurrency(1), WithAutoRun(false))
		w.(*workerBinder[int]).jobNanos.Store(1) // measured: cheap jobs batch
		return fixture{w, started, release, &ran}
	}
	publish := func(t *testing.T, topic Topic[int], n int) {
		t.Helper()
		for i := range n {
			require.True(t, topic.Publish(i))
		}
	}

	t.Run("topic Purge while paused closes the parked jobs", func(t *testing.T) {
		f := newFixture()
		topic := NewTopic[int]()
		sub := f.w.WithTopic(topic)
		publish(t, topic, 40)
		require.NoError(t, f.w.Start())
		<-f.started
		require.NoError(t, f.w.Pause())
		close(f.release)
		f.w.WaitUntilPaused()
		require.Equal(t, 39, f.w.NumPending())

		sub.Purge()

		assert.Equal(t, 0, f.w.NumPending())
		require.NoError(t, f.w.Resume())
		f.w.Wait()
		assert.Equal(t, int32(1), f.ran.Load(), "nothing purged ran")
		f.w.Stop()
	})

	t.Run("queue Purge while stopped, then Restart runs nothing purged", func(t *testing.T) {
		f := newFixture()
		q := f.w.BindQueue()
		for i := range 40 {
			_, ok := q.Add(i)
			require.True(t, ok)
		}
		require.NoError(t, f.w.Start())
		<-f.started
		require.NoError(t, f.w.Stop())
		close(f.release)
		f.w.WaitUntilStopped()
		require.Equal(t, 39, f.w.NumPending())

		q.Purge()
		assert.Equal(t, 0, f.w.NumPending())

		require.NoError(t, f.w.Start())
		f.w.Wait()
		assert.Equal(t, int32(1), f.ran.Load())
		f.w.Stop()
	})

	t.Run("Unsubscribe while stopped: parked jobs were already taken and still run", func(t *testing.T) {
		f := newFixture()
		topic := NewTopic[int]()
		sub := f.w.WithTopic(topic)
		publish(t, topic, 40)
		require.NoError(t, f.w.Start())
		<-f.started
		require.NoError(t, f.w.Stop())
		close(f.release)
		f.w.WaitUntilStopped()

		sub.Unsubscribe()
		assert.Equal(t, 31, f.w.NumPending(), "the 8 unread payloads are dropped, the 31 parked jobs stay")

		require.NoError(t, f.w.Start())
		f.w.Wait()
		assert.Equal(t, int32(32), f.ran.Load(), "the job that ran plus the 31 parked")
		f.w.Stop()
	})
}

// stays fails if cond holds at any point within d.
func stays(t *testing.T, cond func() bool, msg string) {
	t.Helper()
	assert.Never(t, cond, 50*time.Millisecond, time.Millisecond, msg)
}

// A paused queue runs nothing; adds land; the handle counts its jobs, the
// worker does not, so Wait returns; Resume runs them all.
func TestQueuePause(t *testing.T) {
	var ran atomic.Int64
	w := NewWorker(func(Job[int]) { ran.Add(1) }, 2)
	defer w.Stop()

	fifo, prio := w.BindQueue(), w.BindPriorityQueue()
	pq := w.WithQueue(mocks.NewMockPersistentQueue()) // acknowledging storage: the ack path
	for name, c := range map[string]struct {
		IExternalBaseQueue
		add func(int)
	}{
		"fifo":       {fifo, func(i int) { fifo.Add(i) }},
		"priority":   {prio, func(i int) { prio.Add(i, i) }},
		"persistent": {pq, func(i int) { pq.Add(i) }},
	} {
		q := c.IExternalBaseQueue
		t.Run(name, func(t *testing.T) {
			ran.Store(0)
			require.NoError(t, q.Pause())
			assert.True(t, q.IsPaused())
			for i := range 5 {
				c.add(i)
			}

			stays(t, func() bool { return ran.Load() > 0 }, "nothing runs while paused")
			assert.Equal(t, 5, q.Len(), "the handle counts paused jobs")
			assert.Zero(t, w.NumPending(), "the worker does not")
			w.Wait() // returns: paused jobs are not the worker's

			require.NoError(t, q.Resume())
			require.Eventually(t, func() bool { return ran.Load() == 5 }, time.Second, time.Millisecond)
		})
	}
}

// A Resume wakes every worker bound to the storage, through any handle.
func TestQueueResumeWakesEveryWorker(t *testing.T) {
	storage := &resumeCounting{Queue: queues.NewQueue[any]()}
	var ran atomic.Int64
	var handles []Queue[int]
	for range 3 {
		w := NewWorker(func(Job[int]) { ran.Add(1) })
		defer w.Stop()
		handles = append(handles, w.WithQueue(storage))
	}

	require.NoError(t, handles[0].Pause())
	for i, h := range handles {
		h.Add(i)
	}
	stays(t, func() bool { return ran.Load() > 0 }, "paused for every worker")

	require.NoError(t, handles[2].Resume())
	assert.EqualValues(t, 3, storage.resumes.Load(), "each worker's hook heard the Resume")
	require.Eventually(t, func() bool { return ran.Load() == 3 }, time.Second, time.Millisecond)
}

// resumeCounting counts the Resume calls its hooks get, one per bound worker.
type resumeCounting struct {
	*queues.Queue[any]
	resumes atomic.Int64
}

func (q *resumeCounting) OnPauseChange(fn func(bool)) func() {
	return q.Queue.OnPauseChange(func(p bool) {
		if !p {
			q.resumes.Add(1)
		}
		fn(p)
	})
}

// The worker pause and the queue pause are separate: a job runs only when
// neither is paused, and resuming one does not resume the other.
func TestWorkerAndQueuePause(t *testing.T) {
	var ran atomic.Int64
	w := NewWorker(func(Job[int]) { ran.Add(1) })
	defer w.Stop()
	q := w.BindQueue()

	require.NoError(t, w.Pause())
	require.NoError(t, q.Pause())
	q.Add(1)

	require.NoError(t, w.Resume())
	stays(t, func() bool { return ran.Load() > 0 }, "queue still paused")

	require.NoError(t, w.Pause())
	require.NoError(t, q.Resume())
	stays(t, func() bool { return ran.Load() > 0 }, "worker still paused")

	require.NoError(t, w.Resume())
	require.Eventually(t, func() bool { return ran.Load() == 1 }, time.Second, time.Millisecond)
}

// A batch the worker took before the Pause is cut at the next job: the rest
// waits, out of the worker's pending, until the Resume.
func TestQueuePauseParksBatchTail(t *testing.T) {
	release := make(chan struct{})
	var ran atomic.Int64
	w := NewWorker(func(j Job[int]) {
		if j.Data() == 0 {
			<-release
		}
		ran.Add(1)
	}, 1)
	defer w.Stop()
	q := w.BindQueue()

	require.NoError(t, w.Pause())
	for i := range 10 {
		q.Add(i)
	}
	require.NoError(t, w.Resume()) // concurrency 1: one batch of all 10
	require.Eventually(t, func() bool { return q.Len() == 0 }, time.Second, time.Millisecond, "taken in one batch")

	require.NoError(t, q.Pause())
	close(release)
	require.Eventually(t, func() bool { return ran.Load() == 1 }, time.Second, time.Millisecond)
	stays(t, func() bool { return ran.Load() > 1 }, "the rest waits")
	assert.Zero(t, w.NumPending(), "held jobs are not pending")
	w.Wait()

	require.NoError(t, q.Resume())
	require.Eventually(t, func() bool { return ran.Load() == 10 }, time.Second, time.Millisecond)
}

// staleStorage is paused by another process: its Paused cache says running
// until a Dequeue finds the flag, as QueuePauser requires.
type staleStorage struct {
	*queues.Queue[any]
	remote   atomic.Bool
	cache    atomic.Bool
	dequeues atomic.Int64
}

func (s *staleStorage) Pause() error  { s.remote.Store(true); s.cache.Store(true); return nil }
func (s *staleStorage) Resume() error { s.remote.Store(false); s.cache.Store(false); return nil }
func (s *staleStorage) Paused() bool  { return s.cache.Load() }
func (s *staleStorage) Dequeue() (any, bool) {
	s.dequeues.Add(1)
	if s.remote.Load() {
		s.cache.Store(true)
		return nil, false
	}
	return s.Queue.Dequeue()
}

// A stale cache costs one empty dequeue, never a spin.
func TestQueuePauseStaleCache(t *testing.T) {
	s := &staleStorage{Queue: queues.NewQueue[any]()}
	var ran, errs atomic.Int64
	w := NewWorker(func(Job[int]) { ran.Add(1) }, WithErrHandler(func(Worker, error) { errs.Add(1) }))
	defer w.Stop()
	q := w.WithQueue(s)

	s.remote.Store(true) // paused elsewhere; this process has not heard
	q.Add(1)
	stays(t, func() bool { return ran.Load() > 0 }, "the storage refuses")
	assert.LessOrEqual(t, s.dequeues.Load(), int64(2), "no spin")
	assert.True(t, q.IsPaused(), "the refused dequeue set the cache")

	require.NoError(t, q.Resume()) // no PauseNotifier: the next add wakes it
	q.Add(2)
	require.Eventually(t, func() bool { return ran.Load() == 2 }, time.Second, time.Millisecond)
	assert.Zero(t, errs.Load(), "a refused dequeue is not an error")
}

// Storage that cannot pause says so.
func TestQueuePauseUnsupported(t *testing.T) {
	w := NewWorker(func(Job[int]) {})
	defer w.Stop()
	// Embedding an interface hides the mocks' in-memory pause.
	q := w.WithQueue(struct{ IPersistentQueue }{mocks.NewMockPersistentQueue()})
	assert.ErrorIs(t, q.Pause(), ErrPauseUnsupported)
	assert.ErrorIs(t, q.Resume(), ErrPauseUnsupported)
	assert.False(t, q.IsPaused())

	dq := NewQueue[int](struct{ IPersistentQueue }{mocks.NewMockPersistentQueue()})
	assert.ErrorIs(t, dq.Pause(), ErrPauseUnsupported)
	dpq := NewPriorityQueue[int](struct{ IPersistentPriorityQueue }{mocks.NewMockPersistentPriorityQueue()})
	assert.ErrorIs(t, dpq.Resume(), ErrPauseUnsupported)

	pausable := NewQueue[int](mocks.NewMockPersistentQueue())
	require.NoError(t, pausable.Pause(), "a producer handle forwards to its storage")
	assert.True(t, pausable.IsPaused())
	require.NoError(t, pausable.Resume())
	pprio := NewPriorityQueue[int](mocks.NewMockPersistentPriorityQueue())
	require.NoError(t, pprio.Pause())
	assert.True(t, pprio.IsPaused())
	require.NoError(t, pprio.Resume())
	assert.False(t, pprio.IsPaused())
}

// Pause and Resume racing workers and adds stay consistent (run with -race).
func TestQueuePauseRace(t *testing.T) {
	var ran, errs atomic.Int64
	w := NewWorker(func(Job[int]) { ran.Add(1) }, 4, WithErrHandler(func(Worker, error) { errs.Add(1) }))
	defer w.Stop()
	q := w.BindQueue()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := range 2000 {
			q.Add(i)
		}
	}()
	go func() {
		defer wg.Done()
		for range 200 {
			q.Pause()
			q.Resume()
		}
	}()
	wg.Wait()
	require.NoError(t, q.Resume())
	require.Eventually(t, func() bool { return ran.Load() == 2000 }, 5*time.Second, time.Millisecond)
	assert.Zero(t, errs.Load(), "a Pause between Len and Dequeue is not an error")
}

// sharedStore is shared storage in one process: FIFO or priority items as
// JSON, ack IDs, outcome watches and kept results, like redisq.
type sharedStore struct {
	mu       sync.Mutex
	items    []sharedItem
	pending  map[string]string // ack ID -> job ID
	outcomes map[string]JobOutcome
	watches  map[string][]*func(JobOutcome) // each watch's own cell: its cancel blanks only it
	subs     []func(string)
	nextAck  int
}

type sharedItem struct {
	val  []byte
	prio int
}

func newSharedStore() *sharedStore {
	return &sharedStore{pending: map[string]string{}, outcomes: map[string]JobOutcome{}, watches: map[string][]*func(JobOutcome){}}
}

func (s *sharedStore) push(item any, prio int) bool {
	b, ok := item.([]byte)
	if !ok {
		return false
	}
	s.mu.Lock()
	s.items = append(s.items, sharedItem{b, prio})
	sort.SliceStable(s.items, func(i, j int) bool { return s.items[i].prio < s.items[j].prio })
	subs := append([]func(string){}, s.subs...)
	s.mu.Unlock()
	for _, fn := range subs {
		fn("enqueued")
	}
	return true
}

func (s *sharedStore) Enqueue(item any) bool               { return s.push(item, 0) }
func (s *sharedStore) EnqueueOnce(item any, _ string) bool { return s.push(item, 0) }
func (s *sharedStore) Subscribe(fn func(string)) {
	s.mu.Lock()
	s.subs = append(s.subs, fn)
	s.mu.Unlock()
}
func (s *sharedStore) Dequeue() (any, bool)          { v, ok, _ := s.DequeueWithAckId(); return v, ok }
func (s *sharedStore) Values() []any                 { return nil }
func (s *sharedStore) Purge()                        { s.mu.Lock(); s.items = nil; s.mu.Unlock() }
func (s *sharedStore) Close() error                  { return nil }
func (s *sharedStore) Len() int                      { s.mu.Lock(); defer s.mu.Unlock(); return len(s.items) }
func (s *sharedStore) Acknowledge(ackID string) bool { return s.finish(ackID, JobCompleted, "", nil) }
func (s *sharedStore) Reject(ackID, reason string) bool {
	return s.finish(ackID, JobFailed, reason, nil)
}
func (s *sharedStore) AcknowledgeResult(a string, r []byte) bool {
	return s.finish(a, JobCompleted, "", r)
}

func (s *sharedStore) DequeueWithAckId() (any, bool, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.items) == 0 {
		return nil, false, ""
	}
	it := s.items[0]
	s.items = s.items[1:]
	var env struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(it.val, &env)
	s.nextAck++
	ack := fmt.Sprint("ack-", s.nextAck)
	s.pending[ack] = env.ID
	return it.val, true, ack
}

func (s *sharedStore) finish(ackID string, st JobState, reason string, result []byte) bool {
	s.mu.Lock()
	id, ok := s.pending[ackID]
	delete(s.pending, ackID)
	o := JobOutcome{ID: id, State: st, Error: reason, Result: result}
	var fns []func(JobOutcome)
	if ok && id != "" {
		s.outcomes[id] = o
		for _, p := range s.watches[id] {
			fns = append(fns, *p) // read under mu: a cancel writes it
		}
		delete(s.watches, id)
	}
	s.mu.Unlock()
	for _, fn := range fns {
		fn(o)
	}
	return ok
}

func (s *sharedStore) WatchOutcome(id string, fn func(JobOutcome)) func() {
	catchUp, cancel := s.SubscribeOutcome(id, fn)
	catchUp()
	return cancel
}

func (s *sharedStore) SubscribeOutcome(id string, fn func(JobOutcome)) (catchUp, cancel func()) {
	var once sync.Once
	fire := func(o JobOutcome) { once.Do(func() { fn(o) }) } // one call, live or caught up
	s.mu.Lock()
	p := &fire
	s.watches[id] = append(s.watches[id], p)
	s.mu.Unlock()
	catchUp = func() {
		s.mu.Lock()
		o, ended := s.outcomes[id]
		f := *p
		s.mu.Unlock()
		if ended {
			f(o)
		}
	}
	return catchUp, func() { // this watch only, even after the id's list was reset
		s.mu.Lock()
		defer s.mu.Unlock()
		*p = func(JobOutcome) {}
		if w := slices.DeleteFunc(s.watches[id], func(x *func(JobOutcome)) bool { return x == p }); len(w) > 0 {
			s.watches[id] = w
		} else {
			delete(s.watches, id)
		}
	}
}

// sharedPrio is sharedStore as priority storage.
type sharedPrio struct{ *sharedStore }

func (p sharedPrio) Enqueue(item any, prio int) bool               { return p.push(item, prio) }
func (p sharedPrio) EnqueueOnce(item any, prio int, _ string) bool { return p.push(item, prio) }

// resultless hides AcknowledgeResult.
type resultless struct{ *sharedStore }

func (resultless) AcknowledgeResult() {}

var (
	_ IPersistentQueue            = (*sharedStore)(nil)
	_ ISubscribable               = (*sharedStore)(nil)
	_ OutcomeWatcher              = (*sharedStore)(nil)
	_ OutcomeSubscriber           = (*sharedStore)(nil)
	_ ResultAcknowledgeable       = (*sharedStore)(nil)
	_ EnqueuedResultJob[int]      = (*remoteJob[int])(nil)
	_ EnqueuedJob                 = (*job[int])(nil) // WaitContext in memory too
	_ EnqueuedResultGroupJob[int] = (*remoteGroup[int])(nil)
	_ EnqueuedErrGroupJob         = (*remoteGroup[int])(nil)
)

func TestWithQueueSharedWorker(t *testing.T) {
	s := newSharedStore()
	ran := make(chan int, 1)
	w := NewWorker(func(j Job[int]) { ran <- j.Data() })
	defer w.Stop()

	q := w.WithQueue(s)
	j, ok := q.Add(7, WithJobId("TestWithQueueSharedWorker1"))
	require.True(t, ok)
	assert.NotEmpty(t, j.ID(), "the given ID matches the outcome")

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	require.NoError(t, j.WaitContext(ctx))
	assert.Equal(t, 7, <-ran)
	assert.Equal(t, "Closed", j.Status())
}

func TestWithQueueSharedErrWorker(t *testing.T) {
	s := newSharedStore()
	w := NewErrWorker(func(j Job[string]) error {
		if j.Data() == "bad" {
			return errors.New("bad data")
		}
		return nil
	})
	defer w.Stop()

	q := w.WithQueue(s)
	good, _ := q.Add("ok", WithJobId("TestWithQueueSharedErrWorker1"))
	bad, _ := q.Add("bad", WithJobId("TestWithQueueSharedErrWorker2"))
	assert.NoError(t, good.Err())

	var re *RemoteError
	require.ErrorAs(t, bad.Err(), &re)
	assert.Equal(t, "bad data", re.Reason)
}

func TestWithQueueSharedResultWorker(t *testing.T) {
	type out struct{ N int64 }
	s := newSharedStore()
	w := NewResultWorker(func(j Job[int64]) (out, error) { return out{j.Data() * 2}, nil })
	defer w.Stop()

	q := w.WithQueue(s)
	j, ok := q.Add(1<<53+1, WithJobId("TestWithQueueSharedResultWorker1")) // not a float64: the JSON is kept, not re-encoded
	require.True(t, ok)
	r, err := j.Result()
	require.NoError(t, err)
	assert.Equal(t, int64(1<<54+2), r.N)
}

func TestWithPriorityQueueSharedGroup(t *testing.T) {
	s := newSharedStore()
	w := NewResultWorker(func(j Job[int]) (int, error) {
		if j.Data() < 0 {
			return 0, errors.New("neg")
		}
		return j.Data() + 1, nil
	})
	defer w.Stop()

	g := w.WithPriorityQueue(sharedPrio{s}).AddAll([]Item[int]{{ID: "TestWithPriorityQueueSharedGroupi1", Data: 1, Priority: 2}, {ID: "TestWithPriorityQueueSharedGroupi2", Data: -1, Priority: 1}, {ID: "x", Data: 5}})
	g.Wait()
	assert.Equal(t, 0, g.NumPending())

	got := map[int]bool{}
	fails := 0
	for r := range g.Results() { // closes when the group ended
		if r.Err != nil {
			fails++
			continue
		}
		got[r.Data] = true
	}
	assert.Equal(t, 1, fails)
	assert.Equal(t, map[int]bool{2: true, 6: true}, got)
}

func TestResultTooLargeHasNoResult(t *testing.T) {
	s := newSharedStore()
	w := NewResultWorker(func(Job[int]) (string, error) { return string(make([]byte, remoteResultLimit)), nil })
	defer w.Stop()

	j, _ := w.WithQueue(s).Add(1, WithJobId("big"))
	_, err := j.Result()
	assert.ErrorIs(t, err, ErrNoResult)
	assert.NoError(t, j.(EnqueuedErrJob).Err(), "the job still completed")
}

func TestStorageWithoutResultAck(t *testing.T) {
	s := resultless{newSharedStore()}
	w := NewResultWorker(func(Job[int]) (int, error) { return 3, nil })
	defer w.Stop()

	j, _ := w.WithQueue(s).Add(1, WithJobId("s1"))
	_, err := j.Result()
	assert.ErrorIs(t, err, ErrNoResult)
}

func TestProducerAndOpenJob(t *testing.T) {
	s := newSharedStore()
	p := NewResultQueue[int, int](s)
	j, ok := p.Add(4, WithJobId("job-4"))
	require.True(t, ok)
	assert.Equal(t, "job-4", j.ID())

	// consumer, as if in another process
	w := NewResultWorker(func(j Job[int]) (int, error) { return j.Data() * 10, nil })
	defer w.Stop()
	w.WithQueue(s)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	require.NoError(t, j.WaitContext(ctx))
	got, err := j.Result()
	require.NoError(t, err)
	assert.Equal(t, 40, got)

	// another waiter, by ID, after the end: typed result
	r, err := OpenResultJob[int](s, "job-4").Result()
	require.NoError(t, err)
	assert.Equal(t, 40, r)

	// unknown job: waits until ctx ends
	short, stop := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer stop()
	o := OpenJob(s, "nope")
	defer o.Close()
	assert.ErrorIs(t, o.WaitContext(short), context.DeadlineExceeded)

	// an ErrWorker-style wait by ID: Err directly
	assert.NoError(t, OpenErrJob(s, "job-4").Err())
}

func TestDetachedWithoutWatcher(t *testing.T) {
	s := newSharedStore()
	type plain struct{ IPersistentQueue } // no OutcomeWatcher
	p := NewErrQueue[int](plain{s})
	j, ok := p.Add(1)
	require.True(t, ok)
	assert.Empty(t, j.ID(), "IDs are opt-in")
	assert.ErrorIs(t, j.Err(), ErrDetached)
}

func TestRemoteJobCloseAndContext(t *testing.T) {
	s := newSharedStore()
	j, _ := NewErrQueue[int](s).Add(1, WithJobId("rc1")) // no consumer

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	assert.ErrorIs(t, j.WaitContext(ctx), context.DeadlineExceeded)

	require.NoError(t, j.Close())
	assert.ErrorIs(t, j.Err(), ErrDetached)
	assert.True(t, j.IsClosed())
}

func TestPurgeDetachesHandles(t *testing.T) {
	s := newSharedStore()
	w := NewErrWorker(func(Job[int]) error { return nil })
	q := w.WithQueue(s)
	w.Pause() // nothing runs: the job stays queued
	defer w.Stop()

	j, ok := q.Add(1, WithJobId("purged")) // an ID: a watched handle Purge must detach
	require.True(t, ok)
	require.False(t, j.IsClosed(), "watched until Purge")
	q.Purge()
	assert.ErrorIs(t, j.Err(), ErrDetached)
}

// refusing refuses every AcknowledgeResult, as Redis's cjson refuses JSON
// nested past 1000 levels.
type refusing struct{ *sharedStore }

func (refusing) AcknowledgeResult(string, []byte) bool { return false }

func TestRefusedResultStillCompletes(t *testing.T) {
	s := refusing{newSharedStore()}
	w := NewResultWorker(func(Job[int]) (int, error) { return 1, nil })
	defer w.Stop()

	j, _ := w.WithQueue(s).Add(1, WithJobId("r1"))
	_, err := j.Result()
	assert.ErrorIs(t, err, ErrNoResult)
}

func TestGivenIDWatchesAfterPush(t *testing.T) {
	s := newSharedStore()
	s.outcomes["x"] = JobOutcome{ID: "x", State: JobFailed, Error: "old run"}
	clearing := &clearOnPush{s}
	p := NewErrQueue[int](clearing)
	j, _ := p.Add(1, WithJobId("x"))

	w := NewErrWorker(func(Job[int]) error { return nil })
	defer w.Stop()
	w.WithQueue(clearing)
	assert.NoError(t, j.Err(), "not the old run's failure")
}

// clearOnPush drops an id's old outcome on a push with it, as spec 6.13 asks.
type clearOnPush struct{ *sharedStore }

func (c *clearOnPush) EnqueueOnce(item any, id string) bool {
	c.mu.Lock()
	delete(c.outcomes, id)
	c.mu.Unlock()
	return c.push(item, 0)
}

func TestResultProducer(t *testing.T) {
	s := newSharedStore()
	w := NewResultWorker(func(j Job[int]) (string, error) { return fmt.Sprint("r-", j.Data()), nil })
	defer w.Stop()
	w.WithQueue(s)

	j, ok := NewResultQueue[int, string](s).Add(3, WithJobId("p3"))
	require.True(t, ok)
	r, err := j.Result()
	require.NoError(t, err)
	assert.Equal(t, "r-3", r)

	pj, ok := NewResultPriorityQueue[int, string](sharedPrio{newSharedStore()}).Add(1, 0, WithJobId("p1"))
	require.True(t, ok)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	assert.ErrorIs(t, pj.WaitContext(ctx), context.DeadlineExceeded, "no consumer: still waiting")
}

func TestPlainProducerWaits(t *testing.T) {
	s := newSharedStore()
	w := NewWorker(func(Job[int]) {})
	defer w.Stop()
	w.WithQueue(s)

	j, ok := NewQueue[int](s).Add(1, WithJobId("w1")) // EnqueuedJob: Wait only, as NewWorker's
	require.True(t, ok)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	require.NoError(t, j.WaitContext(ctx))

	_, ok = NewErrPriorityQueue[int](sharedPrio{s}).Add(2, 0)
	assert.True(t, ok)
}

func TestInMemoryWaitContext(t *testing.T) {
	release := make(chan struct{})
	w := NewWorker(func(Job[int]) { <-release })
	defer w.Stop()
	j, _ := w.BindQueue().Add(1)

	short, stop := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer stop()
	assert.ErrorIs(t, j.WaitContext(short), context.DeadlineExceeded)

	close(release)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	assert.NoError(t, j.WaitContext(ctx))
}

func TestCloseDetachesHandles(t *testing.T) {
	q := NewErrQueue[int](newSharedStore())
	j, ok := q.Add(1, WithJobId("c1")) // no consumer: it would wait for good
	require.True(t, ok)
	require.NoError(t, q.Close())
	assert.ErrorIs(t, j.Err(), ErrDetached)
}

func TestResultGroupKeepsErrNoResult(t *testing.T) {
	s := resultless{newSharedStore()} // storage keeps no results
	w := NewResultWorker(func(Job[int]) (int, error) { return 1, nil })
	defer w.Stop()

	g := w.WithQueue(s).AddAll([]Item[int]{{ID: "1", Data: 1}, {ID: "2", Data: 2}})
	n := 0
	for r := range g.Results() {
		n++
		assert.ErrorIs(t, r.Err, ErrNoResult, "the result is gone, not zero")
	}
	assert.Equal(t, 2, n)
}

func TestDurablePriorityOrder(t *testing.T) {
	s := newSharedStore()
	var mu sync.Mutex
	var order []string
	w := NewWorker(func(j Job[string]) {
		mu.Lock()
		order = append(order, j.Data())
		mu.Unlock()
	}, WithAutoRun(false), WithConcurrency(1))
	defer w.Stop()

	g := w.WithPriorityQueue(sharedPrio{s}).AddAll([]Item[string]{{ID: "a", Data: "a", Priority: 3}, {ID: "b", Data: "b", Priority: 1}, {ID: "c", Data: "c", Priority: 2}})
	require.NoError(t, w.Start())
	g.Wait()
	assert.Equal(t, []string{"b", "c", "a"}, order, "each item kept its priority")
}

// pushRefused refuses every push.
type pushRefused struct{ *sharedStore }

func (pushRefused) Enqueue(any) bool             { return false }
func (pushRefused) EnqueueOnce(any, string) bool { return false }

type prioRefused struct{ *sharedStore }

func (prioRefused) Enqueue(any, int) bool             { return false }
func (prioRefused) EnqueueOnce(any, int, string) bool { return false }

func TestDurableAddRefused(t *testing.T) {
	s := newSharedStore()
	_, ok := NewQueue[int](pushRefused{s}).Add(1)
	assert.False(t, ok, "refused push")
	_, ok = NewPriorityQueue[int](prioRefused{s}).Add(1, 0)
	assert.False(t, ok, "refused priority push")
	_, ok = NewQueue[chan int](s).Add(make(chan int))
	assert.False(t, ok, "data that does not marshal")

	s.mu.Lock()
	defer s.mu.Unlock()
	assert.Empty(t, s.watches, "the refused job's watch was dropped")
}

func TestDurableBatchStoragePoked(t *testing.T) {
	ran := make(chan string, 1)
	w := NewWorker(func(j Job[string]) { ran <- j.Data() })
	defer w.Stop()

	_, ok := w.WithQueue(&batchTestQueue{}).Add("x") // pops in batches: Add pokes the source
	require.True(t, ok)
	select {
	case got := <-ran:
		assert.Equal(t, "x", got)
	case <-time.After(2 * time.Second):
		t.Fatal("not run")
	}
}

func TestDurableHandles(t *testing.T) {
	s := newSharedStore()
	w := NewErrWorker(func(Job[int]) error { return nil })
	defer w.Stop()

	_, err := w.WithQueue(s).WorkflowItem(1)
	assert.Error(t, err, "no workflow store")
	_, err = w.WithPriorityQueue(sharedPrio{s}).WorkflowItem(1)
	assert.Error(t, err)

	assert.Equal(t, "boom", (&RemoteError{Reason: "boom"}).Error())

	p := NewErrQueue[int](newSharedStore()) // no consumer
	j, _ := p.Add(1, WithJobId("q1"))
	assert.Equal(t, "Queued", j.Status())
	j.(EnqueuedResultJob[struct{}]).Drain()

	idle := NewErrWorker(func(Job[int]) error { return nil })
	idle.Pause() // nothing runs: the group waits
	defer idle.Stop()
	q := idle.WithQueue(newSharedStore())
	g := q.AddAll([]Item[int]{{ID: "1", Data: 1}})
	g.Drain()
	require.NoError(t, q.Close()) // detaches: the group ends
	g.Wait()
	for range g.Errs() { // closes once the group ended
	}
}

func TestOldHandleCloseKeepsNewWatch(t *testing.T) {
	s := newSharedStore()
	c := &clearOnPush{s}
	p := NewErrQueue[int](c)
	w := NewErrWorker(func(Job[int]) error { return nil })
	defer w.Stop()
	w.WithQueue(c)

	old, _ := p.Add(1, WithJobId("r"))
	require.NoError(t, old.Err())
	readd, _ := p.Add(2, WithJobId("r"))
	require.NoError(t, old.Close()) // must not cancel the new watch
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	assert.NoError(t, readd.WaitContext(ctx))
}

func TestRemoteGroupWaitContext(t *testing.T) {
	w := NewResultWorker(func(j Job[int]) (int, error) { return j.Data(), nil }, WithAutoRun(false))
	defer w.Stop()
	g := w.WithQueue(newSharedStore()).AddAll([]Item[int]{{ID: "1", Data: 1}})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	assert.ErrorIs(t, g.WaitContext(ctx), context.DeadlineExceeded, "the worker has not started")

	require.NoError(t, w.Start())
	g.Drain()
	assert.NoError(t, g.WaitContext(context.Background()))
}

// A durable job added with no ID is not tracked (as in v1.10): its handle
// ends at once with ErrDetached, no watch is set, Cancel is unsupported. The
// job itself still runs.
func TestDurableNoIDIsDetached(t *testing.T) {
	s := newSharedStore()
	ran := make(chan int, 1)
	w := NewWorker(func(j Job[int]) { ran <- j.Data() })
	defer w.Stop()

	j, ok := w.WithQueue(s).Add(7)
	require.True(t, ok)
	assert.Equal(t, "", j.ID())
	assert.True(t, j.IsClosed())
	assert.ErrorIs(t, j.Cancel(), ErrCancelUnsupported)
	select {
	case got := <-ran:
		assert.Equal(t, 7, got)
	case <-time.After(2 * time.Second):
		t.Fatal("not run")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	assert.Empty(t, s.watches, "no watch for a job without ID")
}

// fastNoRecord keeps no ended record (redisq's default for completed jobs)
// and runs each job before EnqueueOnce returns: the outcome is published
// before the push call is back.
type fastNoRecord struct{ *sharedStore }

func (s fastNoRecord) EnqueueOnce(item any, _ string) bool {
	if !s.push(item, 0) {
		return false
	}
	_, _, ack := s.DequeueWithAckId()
	s.Acknowledge(ack)
	s.mu.Lock()
	clear(s.outcomes)
	s.mu.Unlock()
	return true
}

// A job with a given ID that ends before the push returns, on storage that
// keeps no record of it, still resolves its handle.
func TestGivenIDOutcomeBeforePushReturns(t *testing.T) {
	j, ok := NewErrQueue[int](fastNoRecord{newSharedStore()}).Add(1, WithJobId("fast"))
	require.True(t, ok)
	done := make(chan struct{})
	go func() { j.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Wait hangs: the outcome came before the watch")
	}
	assert.NoError(t, j.Err())
}

// drainedStorage loses its items between Len and Dequeue, as a Purge does.
type drainedStorage struct {
	IQueue
	refill bool // an Add lands right after the Purge
	calls  atomic.Int32
}

func (s *drainedStorage) Dequeue() (any, bool) {
	if s.calls.Add(1) > 1 {
		return s.IQueue.Dequeue()
	}
	s.IQueue.Purge()
	if s.refill {
		s.IQueue.Enqueue(newJob(2, jobConfigs{}))
	}
	return nil, false
}

// drainedAckStorage is drainedStorage for acknowledging storage.
type drainedAckStorage struct{ drainedStorage }

func (s *drainedAckStorage) DequeueWithAckId() (any, bool, string) {
	v, ok := s.Dequeue()
	return v, ok, "ack"
}

func (s *drainedAckStorage) Acknowledge(string) bool    { return true }
func (s *drainedAckStorage) Reject(string, string) bool { return true }

func TestAckDequeueAfterPurgeIsNotAnError(t *testing.T) {
	var errs atomic.Int32
	s := &drainedAckStorage{drainedStorage{IQueue: queues.NewQueue[any]()}}
	w := NewWorker(func(Job[int]) {}, WithAutoRun(false),
		WithErrHandler(func(Worker, error) { errs.Add(1) }))
	w.WithQueue(s).Add(1)

	assert.NoError(t, w.Start())
	assert.Eventually(t, func() bool { return s.calls.Load() > 0 }, time.Second, time.Millisecond)
	w.Wait()
	assert.NoError(t, w.StopAndWait())
	assert.Zero(t, errs.Load())
}

func TestDequeueAfterPurgeIsNotAnError(t *testing.T) {
	for name, refill := range map[string]bool{"left empty": false, "refilled": true} {
		t.Run(name, func(t *testing.T) {
			var errs, ran atomic.Int32
			s := &drainedStorage{IQueue: queues.NewQueue[iJob[int]](), refill: refill}
			w := NewWorker(func(Job[int]) { ran.Add(1) }, WithAutoRun(false),
				WithErrHandler(func(Worker, error) { errs.Add(1) }))
			w.WithQueue(s).Add(1)

			assert.NoError(t, w.Start())
			assert.Eventually(t, func() bool { return s.calls.Load() > 0 }, time.Second, time.Millisecond)
			w.Wait()
			assert.NoError(t, w.StopAndWait())

			assert.Zero(t, errs.Load())
			if refill {
				assert.EqualValues(t, 1, ran.Load())
			}
		})
	}
}

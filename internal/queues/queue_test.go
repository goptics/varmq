package queues

import (
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestQueue(t *testing.T) {
	t.Run("Basic Operations", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		assert.Equal(0, q.Len(), "empty queue should have length 0")

		q.Enqueue(1)
		q.Enqueue(2)

		assert.Equal(2, q.Len(), "queue should have length 2 after adding 2 items")

		val, ok := q.Dequeue()
		assert.True(ok, "dequeue should return true for non-empty queue")
		assert.Equal(1, val, "dequeue should return the first element")

		assert.Equal(1, q.Len(), "queue should have length 1 after removing 1 item")

		val, ok = q.Dequeue()
		assert.True(ok, "dequeue should return true for non-empty queue")
		assert.Equal(2, val, "dequeue should return the second element")

		val, ok = q.Dequeue()
		assert.False(ok, "dequeue should return false for empty queue")
		assert.Equal(0, val, "dequeue should return zero value for empty queue")
	})

	t.Run("Empty Queue", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		val, ok := q.Dequeue()
		assert.False(ok, "dequeue should return false for empty queue")
		assert.Equal(0, val, "dequeue should return zero value for empty queue")
	})

	t.Run("Values Method", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()
		q.Enqueue(1)
		q.Enqueue(2)

		values := q.Values()
		expected := []interface{}{1, 2}
		assert.Equal(expected, values, "values should return all items in the queue")
	})

	t.Run("Empty Values Method", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		values := q.Values()
		assert.Empty(values, "empty queue should return empty slice")
		assert.NotNil(values, "empty queue should return non-nil slice")
	})

	t.Run("Purge Method", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()
		q.Enqueue(1)
		q.Enqueue(2)

		assert.Equal(2, q.Len(), "queue should have length 2 before purge")

		q.Purge()

		assert.Equal(0, q.Len(), "queue should be empty after purge")

		// Verify the queue is usable after purge
		q.Enqueue(3)
		assert.Equal(1, q.Len(), "queue should have length 1 after adding to purged queue")
	})

	t.Run("Close Method", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()
		q.Enqueue(1)
		q.Enqueue(2)

		assert.Equal(2, q.Len(), "queue should have length 2 before close")

		err := q.Close()
		assert.NoError(err, "close should not return an error")
		assert.Equal(2, q.Len(), "queue should have length 2 after close")

		// Verify the queue wouldn't be usable after close
		ok := q.Enqueue(3)
		assert.False(ok, "enqueue should fail after close")

		val, ok := q.Dequeue()
		assert.True(ok)
		assert.Equal(1, val, "dequeue should return the first element")
		assert.Equal(1, q.Len(), "queue should have length 1 after dequeuing from closed queue")
	})

	t.Run("Type Assertion Failure", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		// Try to enqueue wrong type using interface{}
		var item interface{} = "string"
		ok := q.Enqueue(item)
		assert.False(ok, "enqueue should fail for wrong type")
		assert.Equal(0, q.Len(), "queue should remain empty after failed enqueue")
	})

	t.Run("Chunk Capacity Growth", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		// Fill initial chunk (1024 capacity)
		for i := range 1024 {
			ok := q.Enqueue(i)
			assert.True(ok, "enqueue should succeed within initial capacity")
		}

		// Add one more to trigger new chunk creation
		ok := q.Enqueue(1024)
		assert.True(ok, "enqueue should succeed and create new chunk")
		assert.Equal(1025, q.Len(), "queue should have 1025 items after chunk growth")

		// Verify FIFO order is maintained across chunks
		for i := range 1025 {
			val, ok := q.Dequeue()
			assert.True(ok, "dequeue should succeed")
			assert.Equal(i, val, "items should maintain FIFO order across chunks")
		}
	})

	t.Run("Multiple Chunk Growth", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		// Add enough items to create multiple chunks
		itemCount := 3000 // This will create multiple chunks with growing capacities
		for i := range itemCount {
			ok := q.Enqueue(i)
			assert.True(ok, "enqueue should succeed")
		}

		assert.Equal(itemCount, q.Len(), "queue should have all items")

		// Verify all items are retrievable in correct order
		for i := range itemCount {
			val, ok := q.Dequeue()
			assert.True(ok, "dequeue should succeed")
			assert.Equal(i, val, "items should maintain FIFO order across multiple chunks")
		}

		assert.Equal(0, q.Len(), "queue should be empty after dequeuing all items")
	})

	t.Run("Different Data Types", func(t *testing.T) {
		t.Run("Pointer Queue", func(t *testing.T) {
			assert := assert.New(t)
			q := NewQueue[*int]()

			val1 := 42
			val2 := 84

			q.Enqueue(&val1)
			q.Enqueue(&val2)

			ptr, ok := q.Dequeue()
			assert.True(ok)
			assert.Equal(&val1, ptr)
			assert.Equal(42, *ptr.(*int))

			ptr, ok = q.Dequeue()
			assert.True(ok)
			assert.Equal(&val2, ptr)
			assert.Equal(84, *ptr.(*int))
		})
	})

	t.Run("Concurrent Operations", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		const numGoroutines = 10
		const itemsPerGoroutine = 100

		var wg sync.WaitGroup

		// Concurrent enqueues
		for i := range numGoroutines {
			wg.Add(1)
			go func(start int) {
				defer wg.Done()
				for j := 0; j < itemsPerGoroutine; j++ {
					q.Enqueue(start*itemsPerGoroutine + j)
				}
			}(i)
		}

		wg.Wait()

		// Check total count
		assert.Equal(numGoroutines*itemsPerGoroutine, q.Len(), "all items should be enqueued")

		// Concurrent dequeues
		results := make([]int, numGoroutines*itemsPerGoroutine)
		var mu sync.Mutex
		index := 0

		for range numGoroutines {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for j := 0; j < itemsPerGoroutine; j++ {
					if val, ok := q.Dequeue(); ok {
						mu.Lock()
						results[index] = val.(int)
						index++
						mu.Unlock()
					}
				}
			}()
		}

		wg.Wait()

		// Verify all items were dequeued
		assert.Equal(0, q.Len(), "queue should be empty after concurrent dequeues")
		assert.Equal(numGoroutines*itemsPerGoroutine, index, "all items should be dequeued")
	})

	t.Run("Values Method Across Chunks", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		// Add items across multiple chunks
		for i := range 2048 { // This will span multiple chunks
			q.Enqueue(i)
		}

		values := q.Values()
		assert.Equal(2048, len(values), "values should return all items across chunks")

		// Verify order is maintained
		for i, val := range values {
			assert.Equal(i, val, "values should maintain correct order across chunks")
		}
	})

	t.Run("Mixed Operations", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		// Add some initial items
		q.Enqueue(1)
		q.Enqueue(2)
		q.Enqueue(3)

		// Interleave: add two, remove one. Removed values must come out in FIFO order.
		want := []int{1, 2, 3, 10, 11, 12, 13, 14, 15, 16}
		for i := range 10 {
			q.Enqueue(10 + i*2)
			q.Enqueue(10 + i*2 + 1)

			v, ok := q.Dequeue()
			assert.True(ok, "dequeue should succeed")
			assert.Equal(want[i], v, "dequeue should keep FIFO order")
		}

		// 3 + 20 - 10 = 13 left: 17..29 in order
		assert.Equal(13, q.Len(), "queue should have correct length after mixed operations")
		rest := q.Values()
		assert.Len(rest, 13)
		for i, v := range rest {
			assert.Equal(17+i, v, "remaining items should keep FIFO order")
		}
	})

	t.Run("Circular Buffer Behavior", func(t *testing.T) {
		assert := assert.New(t)
		q := NewQueue[int]()

		// Add and remove elements to advance the front index
		for i := 1; i <= 5; i++ {
			q.Enqueue(i)
		}

		// Remove 3 elements
		for range 3 {
			q.Dequeue()
		}

		// Add more elements, which should wrap around in the circular buffer
		for i := 6; i <= 12; i++ {
			q.Enqueue(i)
		}

		// Check total queue length
		assert.Equal(9, q.Len(), "queue should have 9 elements (2 remaining + 7 new)")

		// Check the values are in the correct order
		expected := []int{4, 5, 6, 7, 8, 9, 10, 11, 12}
		for _, exp := range expected {
			val, ok := q.Dequeue()
			assert.True(ok)
			assert.Equal(exp, val, "elements should maintain FIFO order after wrap-around")
		}
	})

	t.Run("SetCapacity", func(t *testing.T) {
		t.Run("clamps negative values to zero", func(t *testing.T) {
			q := NewQueue[int]()
			q.SetCapacity(-10)
			for i := range 100 {
				assert.True(t, q.Enqueue(i), "negative capacity means unlimited")
			}
		})

		t.Run("zero means unlimited", func(t *testing.T) {
			q := NewQueue[int]()
			q.SetCapacity(0)

			for i := range 100 {
				ok := q.Enqueue(i)
				assert.True(t, ok, "enqueue should always succeed with zero capacity")
			}
			assert.Equal(t, 100, q.Len())
		})

		t.Run("enqueue blocked at capacity", func(t *testing.T) {
			q := NewQueue[int]()
			q.SetCapacity(3)

			assert.True(t, q.Enqueue(1))
			assert.True(t, q.Enqueue(2))
			assert.True(t, q.Enqueue(3))
			assert.False(t, q.Enqueue(4), "enqueue should fail when at capacity")
			assert.Equal(t, 3, q.Len())
		})

		t.Run("enqueue resumes after dequeue frees space", func(t *testing.T) {
			q := NewQueue[int]()
			q.SetCapacity(2)

			q.Enqueue(1)
			q.Enqueue(2)
			assert.False(t, q.Enqueue(3), "should be at capacity")

			q.Dequeue()
			assert.True(t, q.Enqueue(3), "should succeed after dequeue frees space")
			assert.Equal(t, 2, q.Len())
		})
	})
}

func TestQueueAttach(t *testing.T) {
	q := NewQueue[int]()
	calls := 0
	make := func() any { calls++; return &calls }

	first := q.Attach(make)
	assert.Same(t, first, q.Attach(make), "every caller gets the same value")
	assert.Equal(t, 1, calls, "made once")
	assert.NotSame(t, first, NewQueue[int]().Attach(func() any { return new(int) }), "each queue has its own")
}

// A paused queue hands out nothing; adds still land; hooks see each change once.
func TestPause(t *testing.T) {
	for name, q := range map[string]interface {
		Pause() error
		Resume() error
		Paused() bool
		PausedAt() int64
		PauseRefusals() uint64
		OnPauseChange(func(bool)) func()
		Dequeue() (any, bool)
		Len() int
	}{"fifo": NewQueue[int](), "priority": NewPriorityQueue[int]()} {
		t.Run(name, func(t *testing.T) {
			var seen []bool
			cancel := q.OnPauseChange(func(p bool) { seen = append(seen, p) })

			require.NoError(t, q.Pause())
			at := q.PausedAt()
			assert.NotZero(t, at)
			require.NoError(t, q.Pause())
			assert.Equal(t, at, q.PausedAt(), "pausing again keeps the first time")

			switch s := q.(type) {
			case *Queue[int]:
				assert.True(t, s.Enqueue(1))
			case *PriorityQueue[int]:
				assert.True(t, s.Enqueue(1, 0))
			}
			assert.Equal(t, 1, q.Len())
			_, ok := q.Dequeue()
			assert.False(t, ok, "paused")
			assert.EqualValues(t, 1, q.PauseRefusals(), "a refusal is counted")

			require.NoError(t, q.Resume())
			require.NoError(t, q.Resume())
			assert.False(t, q.Paused())
			assert.Zero(t, q.PausedAt())
			v, ok := q.Dequeue()
			assert.True(t, ok)
			assert.Equal(t, 1, v)
			assert.Equal(t, []bool{true, false}, seen, "one call per change")

			cancel()
			require.NoError(t, q.Pause())
			assert.Len(t, seen, 2, "no call after cancel")
		})
	}
}

// A hook cancelled by an earlier hook of the same notify is not called.
func TestPauseHookCancelledMidNotify(t *testing.T) {
	q := NewQueue[int]()
	calls := 0
	var cancels [2]func()
	for i := range cancels {
		cancels[i] = q.OnPauseChange(func(bool) {
			calls++
			cancels[1-i]() // the other one
		})
	}
	require.NoError(t, q.Pause())
	assert.Equal(t, 1, calls, "the second hook was cancelled before its turn")
}

import { Topic, Worker } from "@goptics/varmq"

// A topic fans every published payload out to each subscribed worker.
const topic = new Topic<string>()
const mail: string[] = []
const audit: string[] = []
const mailer = new Worker<string>((job) => void mail.push(job.data))
const auditor = new Worker<string>((job) => void audit.push(job.data))
mailer.withTopic(topic)
auditor.withTopic(topic)

topic.publish("a")
topic.publish("b")
await Promise.all([mailer.wait(), auditor.wait()])
console.log(`mail: ${mail.join(",")}`)
console.log(`audit: ${audit.join(",")}`)

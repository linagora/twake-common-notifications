# Events

## Consumed

- On `activity`, bound to `#`: every fact. The queue is a quorum queue with a delivery limit and its own dead letter exchange. Every replica consumes it.
- A fact is handled once: its `(source, id)` is written in the transaction of its effects, and a redelivery is acked as a duplicate.
- A fact whose `source` is not `twake://<app>`, where `<app>` is the app its `type` names, is dead lettered, and so is a body that is not a CloudEvent.
- A failure is retried only when it may pass later: a lost connection, or a transient database error such as a serialization failure. Any other failure would come back on each retry, so its message is dead lettered.
- The AMQP `user-id` is not checked yet: `@linagora/rabbitmq-client` does not pass it on.

## Published

- On `notifications`, through a transactional outbox: the relay publishes the rows in id order, one replica at a time, with the type as routing key and the CloudEvent id as message id. A failed publish stops the run; the next run starts again from that row.
- Nothing is published yet.
